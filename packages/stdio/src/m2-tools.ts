import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pairM2, readM2Status, type M2Options } from "./m2-direct.js";
import { planLightBurnJob } from "./lightburn.js";
import { cancelM2Job, closeUpM2Job, filmM2Job, loadM2Job, pauseM2Job, photoM2, planM2Job, planM2TestGrid, repeatM2Job, watchM2Job } from "./m2-send.js";
import { findSpot, listJobs, listSettings, saveSettings } from "./m2-store.js";

const host = z.string().optional()
  .describe("The laser's IPv4 address on the local network. Omit to use XTOOL_M2_HOST or the last laser paired.");

const power = z.number().min(1).max(100).describe("Percent of the 20W laser's power.");
const speed = z.number().min(2).max(400).describe("mm per second.");
const passes = z.number().int().min(1).max(10).default(1);
const kind = z.enum(["engrave", "score", "cut"]).describe("engrave fills shapes, score marks along their lines, cut goes through along their lines.");
const spacing = z.number().min(0.05).max(1).default(0.1).describe("Engraving only: distance between rows.");
const material = z.object({
  name: z.string().min(1).max(100).describe("Such as \"basswood plywood\"."),
  thicknessMm: z.number().min(0.05).max(26).describe("Measured or labelled thickness. Loading refuses a surface lower than this."),
  widthMm: z.number().positive().max(2000), heightMm: z.number().positive().max(2000),
  leftMm: z.number().min(-1000).max(432).describe("Distance from the bed's left edge to the material's."),
  topMm: z.number().min(-1000).max(339).describe("Distance from the bed's back edge to the material's."),
  sheet: z.string().min(1).max(100).optional().describe("A name for this particular piece, so later jobs avoid the parts already used. Only valid while it is kept the same way round.")
}).describe("What is on the bed, and where. The job must fit inside it. Ask the user; don't guess.");
const placement = {
  previewPath: z.string().describe("Absolute path for the new preview .svg."),
  leftMm: z.number().min(0).max(432).describe("Distance from the bed's left edge to the design's left edge."),
  topMm: z.number().min(0).max(339).describe("Distance from the bed's back edge to the design's top edge."),
  material
};
const showFirst = "Contacts nothing. Show the user the picture, position, settings, time and any warnings before loading it.";
const plans = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

async function run(task: () => Promise<Record<string, unknown>>) {
  try {
    const data = await task();
    return { structuredContent: data, content: [{ type: "text" as const, text: JSON.stringify(data) }] };
  } catch (error) {
    return { isError: true, content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }] };
  }
}

export function registerM2Tools(server: McpServer, options: M2Options = {}): void {
  server.registerTool("m2_pair", {
    description: "Pair this server with an xTool M2 over the network, without xTool Studio. Someone must press the button on the laser while this runs, so tell the user to stand by it and wait until they are ready before calling. Call only when the laser is idle. Pairing is needed once per laser. This server uses it only to read status.",
    inputSchema: {
      host,
      waitSeconds: z.number().int().min(10).max(300).default(50).describe("How long to wait for the button press."),
      forget: z.boolean().default(false).describe("Discard the saved pairing for this laser first.")
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, args => run(() => pairM2(args, options)));

  server.registerTool("m2_status", {
    description: "Read a paired xTool M2's status over the network, without xTool Studio: mode, running job, lid, fitted head, head temperature, and usage totals. Values are the laser's own. It cannot move the head, fire the laser, start a job, or change a setting.",
    inputSchema: { host },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, args => run(() => readM2Status(args, options)));
}

/** Off unless the user sets XTOOL_M2_JOBS=1, because these tools move the laser head and load jobs. */
export function registerM2JobTools(server: McpServer, options: M2Options = {}): void {
  if (process.env.XTOOL_M2_JOBS !== "1") return;

  server.registerTool("m2_plan_job", {
    description: "Plan a job for an xTool M2 with the 20W blue laser, and save a picture of where it lands on the bed. Each layer engraves, scores or cuts one SVG, photo or line of text; engraving always runs first and cutting last. " + showFirst + " Place small jobs near a corner or edge of the sheet, not its middle; m2_find_spot suggests where. Look for settings with m2_material_settings first. On a real M2, engraving has only been tried with solid rectangles at 240 mm/s and 0.1 mm row spacing, so start anything else with a small piece. Can't print in color; use xTool Studio for that.",
    inputSchema: {
      name: z.string().min(1).max(100),
      layers: z.array(z.object({
        kind, powerPercent: power, speedMmS: speed, passes, lineSpacingMm: spacing,
        svgPath: z.string().optional().describe("Absolute path to an SVG sized in mm."),
        color: z.string().optional().describe("Use only the SVG's shapes with this fill or stroke color, such as #ff0000. Omit for all of them."),
        imagePath: z.string().optional().describe("Absolute path to a .png or .jpg to engrave as dots. Needs widthMm."),
        widthMm: z.number().positive().max(420).optional(),
        invert: z.boolean().optional().describe("Burn the photo's light parts instead of its dark ones."),
        text: z.string().max(500).optional().describe("One line of text. Needs fontPath and heightMm."),
        fontPath: z.string().optional().describe("Absolute path to a .ttf or .otf font."),
        heightMm: z.number().positive().max(300).optional().describe("The text's font size."),
        xMm: z.number().min(-500).max(500).default(0).describe("Where a photo or text goes, in the same coordinates as the SVG."),
        yMm: z.number().min(-500).max(500).default(0)
      })).min(1).max(20),
      align: z.enum(["design", "page"]).default("design").describe("What leftMm and topMm position: the design's outline, or the SVG's page. Use page when separate jobs must line up."),
      ...placement
    },
    annotations: plans
  }, args => run(() => planM2Job(args, options)));

  server.registerTool("m2_plan_lightburn_job", {
    description: "Plan an xTool M2 job from the design open in LightBurn on this computer, with LightBurn's own layers, power, speed, passes and line interval. Needs LightBurn 2.3 or later with Allow AI Assistants (MCP) turned on. It only reads from LightBurn. The project must be saved, because a shape's own Power Scale is only in the saved file. It refuses, and lists why, if the design uses anything that wouldn't carry over. A Fill layer engraves. LightBurn's Line doesn't say whether to score or cut, so ask the user about each Line layer and pass their answer in lineLayers. Never guess it from the layer's name or power. Contacts no laser. Show the user the picture, position, settings, time and any warnings before loading it.",
    inputSchema: {
      name: z.string().min(1).max(100),
      lineLayers: z.array(z.object({
        layer: z.number().int().min(0).max(29).describe("The layer's number in LightBurn, such as 2 for layer 02."),
        kind: z.enum(["score", "cut"]).describe("score marks the surface, cut goes through.")
      })).max(30).default([]).describe("What the user said each Line layer is for. Omit it the first time to get the list to ask about."),
      align: z.enum(["design", "page"]).default("design").describe("What leftMm and topMm position: the outline of what burns, or the box around everything on LightBurn's page, including layers with Output off. Use page when a sheet edge is drawn, or when front and back must line up."),
      ...placement
    },
    annotations: { ...plans, openWorldHint: true }
  }, args => run(() => planLightBurnJob(args, options)));

  server.registerTool("m2_plan_test_grid", {
    description: "Plan a grid of small squares with different powers (across) and speeds (down), to find settings for a material. " + showFirst + " Afterwards, save the best square's settings with m2_save_material_settings.",
    inputSchema: {
      kind, powers: z.array(power).min(1).max(12), speeds: z.array(speed).min(1).max(12), passes, lineSpacingMm: spacing,
      cellMm: z.number().min(3).max(30).default(6), gapMm: z.number().min(1).max(20).default(2),
      label: z.object({ powerPercent: power, speedMmS: speed, passes }).optional().describe("Settings to mark each row and column's number with. Omit for no numbers."),
      ...placement
    },
    annotations: plans
  }, ({ previewPath, leftMm, topMm, material, ...grid }) =>
    run(() => planM2TestGrid({ name: `Test grid: ${grid.kind} ${material.name}`, previewPath, leftMm, topMm, material, grid }, options)));

  server.registerTool("m2_find_spot", {
    description: "Find the free spot nearest a corner of the material for something of a given size, avoiding what earlier jobs used on the same named sheet. Contacts nothing. It only knows about jobs this server loaded, so ask the user, or look at an m2_photo, for other holes and fixtures.",
    inputSchema: {
      material, widthMm: z.number().positive(), heightMm: z.number().positive(),
      marginMm: z.number().min(0).max(50).default(3).describe("Space to leave from edges and used areas. Use 5 or more when the positions were read off a photo, which can be 2 to 3 mm out."),
      corner: z.enum(["top-left", "top-right", "bottom-left", "bottom-right"]).default("top-left"),
      avoid: z.array(z.object({ leftMm: z.number(), topMm: z.number(), widthMm: z.number().positive(), heightMm: z.number().positive() })).max(100).default([])
        .describe("Other areas to avoid, measured from the material's top-left corner.")
    },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, args => run(() => findSpot(args, options)));

  server.registerTool("m2_material_settings", {
    description: "List the material settings the user has saved after they worked on this laser. If there are none for a material, suggest a small m2_plan_test_grid.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, () => run(async () => ({ settings: await listSettings(options) })));

  server.registerTool("m2_save_material_settings", {
    description: "Save settings that worked, replacing any for the same material, thickness and kind. Save only what the user has seen work on this laser.",
    inputSchema: {
      material: z.string().min(1).max(100), thicknessMm: z.number().min(0.05).max(26), kind, powerPercent: power, speedMmS: speed, passes,
      note: z.string().max(500).optional()
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }, args => run(() => saveSettings(args, options)));

  server.registerTool("m2_job_history", {
    description: "List the jobs this server has loaded onto an M2, newest first, with their settings, where they landed, how they ended, and how long they took against the estimate. An outcome is known only for jobs followed with m2_watch_job or cancelled here.",
    inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, ({ limit }) => run(async () => ({ jobs: (await listJobs(options)).slice(0, limit) })));

  server.registerTool("m2_repeat_job", {
    description: "Plan a job from m2_job_history again, with the same lines and settings, at a new place. " + showFirst,
    inputSchema: { jobId: z.string().uuid(), ...placement },
    annotations: plans
  }, args => run(() => repeatM2Job(args, options)));

  server.registerTool("m2_load_job", {
    description: "Load a planned job onto a paired xTool M2. This MOVES the laser head to measure the material's height, with the beam off, then leaves the job waiting. It never starts the job: someone standing at the laser starts it with its button. Call only after the user has approved this exact plan, and has confirmed that the material is in place and, if the plan says needsBasePlatePad, that the base plate is covered. Never infer those confirmations.",
    inputSchema: {
      host,
      planId: z.string().uuid(),
      measureXMm: z.number().min(0).max(432).describe("Where to measure, from the bed's left edge. Must be solid material, not a hole or a fixture."),
      measureYMm: z.number().min(0).max(339).describe("Where to measure, from the bed's back edge."),
      basePlateCovered: z.boolean().default(false).describe("Required when the plan says needsBasePlatePad: the user confirmed that a laser-safe pad covers the base plate under all of the job."),
      userApprovedPlan: z.literal(true).describe("The user saw this plan's position and settings and said to load it.")
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  }, args => run(() => loadM2Job(args, options)));

  server.registerTool("m2_photo", {
    description: "Take a photo of a paired xTool M2's bed with its overhead camera and save it. With a planId, also save the photo with the job's lines drawn where they will land; show that to the user before loading the job. The lights come on briefly. Nothing moves.",
    inputSchema: {
      host,
      photoPath: z.string().describe("Absolute path for the new .jpg."),
      planId: z.string().uuid().optional(),
      overlayPath: z.string().optional().describe("Absolute path for the new .svg with the job drawn on the photo. Needs planId."),
      heightMm: z.number().min(0).max(30).default(0).describe("Height of the material's top surface above the base plate, to place the lines correctly.")
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, args => run(() => photoM2(args, options)));

  server.registerTool("m2_film_job", {
    description: "Film the job loaded on a paired xTool M2 with its overhead camera and save an MP4. Call it after m2_load_job and before the user presses the button. It films until the job ends or the time is up, and doesn't start or stop the job.",
    inputSchema: {
      host,
      videoPath: z.string().describe("Absolute path for the new .mp4."),
      maxSeconds: z.number().int().min(5).max(1800).default(300)
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, args => run(() => filmM2Job(args, options)));

  server.registerTool("m2_watch_job", {
    description: "Follow the job loaded on a paired xTool M2. Returns as soon as the job starts, with its expected end, then again when it finishes, pauses or stops, or when waitSeconds pass. Call it again while over is false. Tell the user when the job starts and when it finishes, each time before calling anything else. When it has finished, call m2_close_ups. The percentage is a guess from the estimated time, as the laser doesn't report progress. tookSeconds includes pauses, and is given only if the start and the end were both seen. This only reads, and never starts or stops anything.",
    inputSchema: { host, waitSeconds: z.number().int().min(0).max(600).default(45).describe("Keep this under the client's own time limit for tools.") },
    annotations: { readOnlyHint: true, openWorldHint: true }
  }, (args, { _meta, sendNotification }) => run(() => watchM2Job(args, options, ({ percent, state }) => {
    const progressToken = _meta?.progressToken;
    if (progressToken === undefined) return;
    sendNotification({ method: "notifications/progress", params: { progressToken, progress: percent, total: 100, message: state } }).catch(() => {});
  })));

  server.registerTool("m2_close_ups", {
    description: "Photograph the job that just finished on a paired xTool M2, with the camera on its head. This MOVES the laser head over the job, with the beam off, and takes about 3 seconds a photo. Call it after every job that m2_watch_job says has finished, unless the user doesn't want photos, but first tell the user that the job is done and to keep the lid closed and their hands out. Show them the photos. The head stays still while the lid is open, and why says so. showsWholeArea is false if the job was too large for 6 photos or reached the bed's left edge, which the camera can't see.",
    inputSchema: { host },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, args => run(() => closeUpM2Job(args, options)));

  server.registerTool("m2_pause_job", {
    description: "Pause the job running on a paired xTool M2. It can't be resumed from here: only a person at the laser can carry on. In an emergency, tell the user to open the lid instead of waiting for this.",
    inputSchema: { host },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  }, args => run(() => pauseM2Job(args, options)));

  server.registerTool("m2_cancel_job", {
    description: "Stop and unload whatever job a paired xTool M2 has waiting or running, including one sent by xTool Studio. In an emergency, tell the user to open the lid instead of waiting for this.",
    inputSchema: { host },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  }, args => run(() => cancelM2Job(args, options)));
}
