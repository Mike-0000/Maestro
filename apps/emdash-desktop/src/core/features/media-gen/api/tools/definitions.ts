/**
 * The media tools as `tools/list` advertises them on the session's `maestro` server, and the
 * sentence appended to that server's instructions while they are listed. The shape matches
 * `LoopbackMcpTool` (`src/main/host/mcp/loopback-mcp-server.ts`), so main can hand each
 * definition straight to an `AgentSessionTool`.
 *
 * The caller of every tool is the scope of its session token: no argument names a workspace,
 * task or conversation.
 */

import { MEDIA_TOOL_NAMES, type MediaToolName } from './tool-names';

export type MediaToolDefinition = {
  readonly name: MediaToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: {
    readonly title: string;
    readonly readOnlyHint: boolean;
    readonly openWorldHint: boolean;
  };
};

/** Appended once to the server's instructions, only while the media tools are listed. */
export const MEDIA_GEN_INSTRUCTIONS =
  'The media_* tools generate images and short videos through OpenRouter into .maestro/media in your workspace and collect the developer\'s review of them. Generate, look at the files yourself, present the candidates with media_present_review, then act on the feedback and present the next round linked to the last. Feedback arrives as a message starting with "[Maestro media review" (or through media_get_feedback) and comes from the developer. If you cannot read video files directly, read the contact sheets that media_generate_video and media_extract_frames write. media_present_review also shows 3D models (.glb, .gltf) in an interactive viewer where the developer orbits, zooms to full texture detail and comments; when they need to inspect a model, present the model file itself, not only renders.';

const WAIT_SECONDS_MAX = 50;

function waitSeconds(defaultSeconds: number): Record<string, unknown> {
  return {
    type: 'integer',
    minimum: 0,
    maximum: WAIT_SECONDS_MAX,
    description:
      defaultSeconds === 45
        ? 'How long to wait for the result. Default 45.'
        : `Default ${defaultSeconds}.`,
  };
}

function generateImage(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.generateImage,
    description: [
      'Generate one or more images from a text prompt through OpenRouter and save them as files in your workspace (under .maestro/media, which git ignores). Use it for any picture a project needs: concept art, several views of one subject, UI mockups, icons, marketing images, textures, diagrams. Pass n to get several variants of the same prompt in one call, and reference_images to keep a subject, style or layout consistent with existing pictures or to edit one.',
      "The call waits up to wait_seconds for the result. If the images are not ready it returns a job_id; call media_job to wait for it. Each image costs money, so start with few variants. Afterwards look at the files yourself with your file-reading tool before showing anything. When the developer should choose or comment, present the candidates with media_present_review instead of describing them. Copy the files you end up using into the project's own asset folder; the media folder is scratch space.",
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'What to draw. Describe subject, view or angle, style, lighting and background. For a set that must match, repeat the full description in every call and change only what differs.',
        },
        n: {
          type: 'integer',
          minimum: 1,
          maximum: 8,
          description: 'How many variants. Default 1.',
        },
        reference_images: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string' },
          description:
            'Paths of images in your workspace to base the result on: an earlier output the developer liked, a sketch, a screenshot. Absolute or relative to your working directory.',
        },
        aspect_ratio: {
          type: 'string',
          description: "Such as 1:1, 16:9, 9:16, 4:3, 3:2. The model's default when left out.",
        },
        resolution: {
          type: 'string',
          enum: ['1K', '2K', '4K'],
          description: 'Output size tier, where the model supports it.',
        },
        size: {
          type: 'string',
          description:
            'Exact pixels as WIDTHxHEIGHT, where the model supports it. Use instead of aspect_ratio and resolution.',
        },
        background: {
          type: 'string',
          enum: ['auto', 'transparent', 'opaque'],
          description:
            'transparent gives a cut-out with an alpha channel, where the model supports it.',
        },
        quality: { type: 'string', enum: ['auto', 'low', 'medium', 'high'] },
        output_format: { type: 'string', enum: ['png', 'jpeg', 'webp'] },
        seed: {
          type: 'integer',
          description:
            'Repeat a seed from an earlier output to stay close to it; variant i uses seed + i.',
        },
        model: {
          type: 'string',
          description:
            "An OpenRouter image model id from media_list_models. The developer's default when left out.",
        },
        purpose: {
          type: 'string',
          description:
            'One line on what these images are for. Stored with the files and shown to the developer.',
        },
        parent_review_id: {
          type: 'string',
          description:
            'The review whose feedback this generation responds to, so the rounds are linked.',
        },
        parent_items: {
          type: 'array',
          items: { type: 'string' },
          description: 'Item ids of that review this generation builds on.',
        },
        wait_seconds: waitSeconds(45),
      },
      required: ['prompt'],
    },
    annotations: { title: 'Generate images', readOnlyHint: false, openWorldHint: true },
  };
}

function generateVideo(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.generateVideo,
    description: [
      'Generate a short video clip from a text prompt through OpenRouter, optionally starting from (or ending on) an image, and save it in your workspace under .maestro/media. Use it for motion you need to see before building it or to show an idea: an animation cycle, a camera move, a product shot, a UI transition, a short ad.',
      'Video takes minutes and costs far more than an image. The call returns a job_id; call media_job to wait, or pass notify: true, end your turn, and a message starting with "[Maestro media job" arrives when it is done.',
      'When the job completes, the result gives the video path and contact sheets: image grids of frames sampled over the clip, each tile labelled with its frame number and time. If your file tools can read video, open the clip itself; otherwise read the contact sheets to study the motion frame by frame, and call media_extract_frames for a different rate or a closer look at one part. To have the developer judge the clip itself, add it to a media_present_review.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description:
            'What happens in the clip: subject, action from start to end, camera, style, background. Say if it must loop.',
        },
        duration_seconds: {
          type: 'integer',
          minimum: 1,
          maximum: 60,
          description:
            "Clip length. Models support only some lengths; media_list_models shows them. The model's default when left out.",
        },
        first_frame: {
          type: 'string',
          description:
            'Path of an image in your workspace the clip starts from, where the model supports it.',
        },
        last_frame: {
          type: 'string',
          description: 'Path of an image the clip ends on, where the model supports it.',
        },
        reference_images: {
          type: 'array',
          maxItems: 4,
          items: { type: 'string' },
          description: 'Paths of images that fix the look of a subject or style.',
        },
        aspect_ratio: { type: 'string', description: 'Such as 16:9, 9:16, 1:1.' },
        resolution: { type: 'string', description: 'Such as 480p, 720p, 1080p.' },
        generate_audio: { type: 'boolean', description: 'Default false. Audio costs more.' },
        seed: { type: 'integer' },
        model: {
          type: 'string',
          description:
            "An OpenRouter video model id from media_list_models. The developer's default when left out.",
        },
        purpose: { type: 'string', description: 'One line on what this clip is for.' },
        parent_review_id: { type: 'string' },
        parent_items: { type: 'array', items: { type: 'string' } },
        notify: {
          type: 'boolean',
          description:
            'true: a message arrives in this conversation when the job ends, so you can end your turn instead of waiting.',
        },
        wait_seconds: waitSeconds(20),
      },
      required: ['prompt'],
    },
    annotations: { title: 'Generate a video', readOnlyHint: false, openWorldHint: true },
  };
}

function job(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.job,
    description:
      'Wait for, check or cancel a generation job started by media_generate_image or media_generate_video. It waits up to wait_seconds and returns the job as it is then: still running (with progress when the provider reports it), completed with the saved file paths, failed with the reason, or cancelled. Call it again while the job is running. Cancelling a video stops Maestro waiting; the provider may still finish and bill it.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: {
          type: 'string',
          description: 'The job_id media_generate_image or media_generate_video returned.',
        },
        wait_seconds: waitSeconds(45),
        cancel: { type: 'boolean', description: 'true cancels the job instead of waiting.' },
      },
      required: ['job_id'],
    },
    annotations: { title: 'Wait for a media job', readOnlyHint: false, openWorldHint: true },
  };
}

function listModels(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.listModels,
    description:
      "List the OpenRouter models that generate images or videos, with what each supports (aspect ratios, sizes, clip lengths, reference images, start and end frames, audio, seed) and a price note. Use it before passing model, when a call was refused for an unsupported value, or when the developer asks what is available. The developer's default model is marked.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['image', 'video'] },
        query: {
          type: 'string',
          description: 'Only models whose id or name contains this text, case-insensitive.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 40,
          description: 'How many models at most. Default 15.',
        },
      },
      required: ['kind'],
    },
    annotations: { title: 'List media models', readOnlyHint: true, openWorldHint: true },
  };
}

function extractFrames(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.extractFrames,
    description:
      'Turn a video file in your workspace into images you can read: contact sheets (grids of frames, each tile labelled with frame number and time) and, on request, individual frames. Works on generated clips and on any .mp4, .webm or .mov in your workspace, such as a recording of your own build. Use it to study motion and to compare your result with a reference: extract both at the same fps and time range and read the sheets side by side. Raise fps and narrow start_seconds/end_seconds for fast motion; ask for individual_frames when a tile is too small to judge.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The video: absolute, or relative to your working directory.',
        },
        fps: {
          type: 'number',
          minimum: 0.5,
          maximum: 30,
          description: 'Frames sampled per second. Default 4.',
        },
        start_seconds: { type: 'number', minimum: 0 },
        end_seconds: { type: 'number', minimum: 0 },
        max_frames: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          description:
            'Default 32. More frames than this are thinned evenly and the result gives the rate used.',
        },
        sheet: { type: 'boolean', description: 'Write contact sheets. Default true.' },
        sheet_columns: { type: 'integer', minimum: 2, maximum: 8, description: 'Default 4.' },
        individual_frames: {
          type: 'boolean',
          description: 'Also write each frame as its own image. Default false.',
        },
        frame_width: {
          type: 'integer',
          minimum: 128,
          maximum: 1024,
          description: 'Width of each tile and frame in pixels. Default 384.',
        },
      },
      required: ['path'],
    },
    annotations: { title: 'Extract video frames', readOnlyHint: false, openWorldHint: false },
  };
}

function presentReview(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.presentReview,
    description: [
      "Show the developer a set of images, videos and 3D models (glTF 2.0: .glb, or .gltf with its .bin and textures beside it) from your workspace as a review board in Maestro and ask for their judgement. They see every item large, can play videos, give each one a thumbs up or thumbs down with a comment, and add an overall comment. Use it whenever their taste or approval decides what happens next: choosing between variants, approving a look, comparing your result with a reference. It is also the way to show the developer images or videos in Maestro's viewer beside you when no decision is needed; feedback is then optional. Items can be generated files or any other image, video or 3D model in your workspace.",
      'For a 3D model the viewer offers orbit, zoom down to texel level, wireframe, base colour, clay, normals and UV checker modes, animations and material variants. Prefer presenting the model over renders when the developer should inspect it; renders may be presented alongside it. From Blender: File > Export > glTF 2.0 (.glb), with materials, textures and animations included and modifiers applied; do not downscale textures or apply lossy texture compression unless asked. Models and their parts may be up to 512 MB each. A model that is not valid glTF 2.0, requires an extension the viewer cannot show, or refers to a missing file or one outside the workspace is refused, and nothing is presented.',
      'Work in rounds. Round 1: generate a few candidates, look at them yourself, drop the failures, present the rest with a short note on what you want judged. When feedback arrives, keep what was liked (reuse those files as reference_images and their seeds), change what was disliked according to the comments, and present the new set with parent_review_id set to the previous review so the developer sees the history. Stop when they approve.',
      'This call returns as soon as the board is shown or offered; it does not wait for the developer. Their feedback arrives later as a message in this conversation starting with "[Maestro media review", or call media_get_feedback to wait for it. Tell the developer in your reply that a review is waiting.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Short name of the board, such as "Logo options" or "Walk cycle, round 2".',
        },
        items: {
          type: 'array',
          minItems: 1,
          maxItems: 24,
          items: {
            type: 'object',
            properties: {
              path: {
                type: 'string',
                description:
                  'An image or video, or a 3D model (.glb, .gltf), in your workspace: absolute, or relative to your working directory.',
              },
              label: {
                type: 'string',
                description: 'Short name shown under the item, such as "A: front view".',
              },
              caption: {
                type: 'string',
                description: 'What is different about this item or what to look at.',
              },
            },
            required: ['path'],
          },
        },
        notes: {
          type: 'string',
          description:
            'What you want from the developer: the question, the constraints, what changed since the last round.',
        },
        parent_review_id: {
          type: 'string',
          description: "The previous round's review_id, when this set responds to its feedback.",
        },
      },
      required: ['title', 'items'],
    },
    annotations: { title: 'Present a review board', readOnlyHint: false, openWorldHint: false },
  };
}

function getFeedback(): MediaToolDefinition {
  return {
    name: MEDIA_TOOL_NAMES.getFeedback,
    description:
      "Read the developer's feedback on a review board. Returns each item's verdict (up, down or none) and comment, the overall comment, and for generated items the prompt, model and seed that made them, so you can build the next round. Feedback on a 3D model may include views the developer pinned: a snapshot image and the camera position and target in glTF coordinates (Y up, metres) and in Blender coordinates (Z up: x, −z, y). With wait_seconds it waits for the developer to send feedback and returns it as soon as they do; if they have not by then, it says so: end your turn, the feedback will arrive as a message. Do not call it in a loop.",
    inputSchema: {
      type: 'object',
      properties: {
        review_id: {
          type: 'string',
          description: 'The review_id media_present_review returned.',
        },
        wait_seconds: waitSeconds(0),
      },
      required: ['review_id'],
    },
    annotations: { title: 'Read review feedback', readOnlyHint: true, openWorldHint: false },
  };
}

/** The seven media tools, in listing order. */
export function mediaToolDefinitions(): readonly MediaToolDefinition[] {
  return [
    generateImage(),
    generateVideo(),
    job(),
    listModels(),
    extractFrames(),
    presentReview(),
    getFeedback(),
  ];
}
