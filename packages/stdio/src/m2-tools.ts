import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { pairM2, readM2Status, type M2Options } from "./m2-direct.js";
import { cancelM2Job, filmM2Job, loadM2Job, photoM2, planM2Job } from "./m2-send.js";

const host = z.string().optional()
  .describe("The laser's IPv4 address on the local network. Omit to use XTOOL_M2_HOST or the last laser paired.");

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
    description: "Plan a cut or a light mark for an xTool M2 with the 20W blue laser from an SVG's outlines, and save a picture of where it lands on the bed. Contacts nothing. It follows every line; filled engraving and images aren't supported, so use xTool Studio for those. Place small jobs near a corner or edge of the sheet, not its middle, so the rest stays usable. Show the user the picture, position, power, speed and passes before loading it.",
    inputSchema: {
      svgPath: z.string().describe("Absolute path to an SVG drawn in millimeters."),
      previewPath: z.string().describe("Absolute path for the new preview .svg."),
      leftMm: z.number().min(0).max(432).describe("Distance from the bed's left edge to the design's left edge."),
      topMm: z.number().min(0).max(339).describe("Distance from the bed's back edge to the design's top edge."),
      operation: z.enum(["cut", "mark"]).describe("mark leaves a shallow line, and refuses settings strong enough to risk cutting through. 20% at 80 mm/s suits plywood."),
      powerPercent: z.number().min(1).max(100),
      speedMmS: z.number().min(2).max(200),
      passes: z.number().int().min(1).max(10).default(1)
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
  }, args => run(() => planM2Job(args)));

  server.registerTool("m2_load_job", {
    description: "Load a planned job onto a paired xTool M2. This MOVES the laser head to measure the material's height, with the beam off, then leaves the job waiting. It never starts the job: someone standing at the laser starts it with its button. Call only after the user has approved this exact plan, and has confirmed that the material is in place and, for a cut, that the base plate is covered. Never infer those confirmations.",
    inputSchema: {
      host,
      planId: z.string().uuid(),
      measureXMm: z.number().min(0).max(432).describe("Where to measure, from the bed's left edge. Must be solid material, not a hole or a fixture."),
      measureYMm: z.number().min(0).max(339).describe("Where to measure, from the bed's back edge."),
      basePlateCovered: z.boolean().default(false).describe("Required for a cut: the user confirmed that a laser-safe pad covers the base plate under all of it."),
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

  server.registerTool("m2_cancel_job", {
    description: "Stop and unload whatever job a paired xTool M2 has waiting or running, including one sent by xTool Studio. In an emergency, tell the user to open the lid instead of waiting for this.",
    inputSchema: { host },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  }, args => run(() => cancelM2Job(args, options)));
}
