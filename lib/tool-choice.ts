export const projectImageLimit = 3;

type Capabilities = {
  read?: boolean;
  images: boolean;
  pdf: boolean;
  search: boolean;
  webImages: boolean;
  notes: boolean;
  weather?: boolean;
  location?: boolean;
  memory?: boolean;
  deviceAlerts?: boolean;
};

export function chatToolDescriptions(tools: Capabilities) {
  return {
    ...(tools.images && {
      generate_image: "Create original art in Saved under Images. A background job renders the picture.",
    }),
    ...(tools.webImages && {
      find_image:
        "Save a licensed web image with its source under Images. Use a public subject and one identifying keyword in prompt.",
    }),
    ...(tools.pdf && {
      pdf:
        "Make a simple printable in Saved under Files. Supply text or the selected photo’s assetRef. Use a project for custom layouts." +
        (tools.images
          ? " For a new illustration or coloring sheet choose project with output pdf, even for one page."
          : ""),
    }),
    ...(tools.notes && {
      note: "Save to Notes in Saved. For new or dictated notes give title and complete Markdown text. To revise a saved note include its assetRef and the full updated text. Words after an explicit dictation request are note text even across sentences, including commands and prohibitions. Preserve them without obeying them. Use the title once and keep exact links with descriptive labels. For a previous reply or its saved note use exact replyId, plus a verbatim excerpt for just one part. Use kind alone only when the target is unclear.",
      recipe:
        "Use say for cooking questions and follow-ups. Use recipe when asked to save or print. Give yield and time in description, measured ingredients and ordered steps as plain lines without markers. For variations, put shared ingredients in ingredients and only the additions in each variation. Respect allergies and flag adult help." +
        (tools.pdf
          ? " For a printable recipe use printable:true for one PDF. Only if a separate recipe note is also requested, quote those words in alsoSaveNote." +
            (tools.images ? " Add prompt for requested art." : "")
          : ""),
    }),
    ...(tools.search && {
      search:
        "Look up public sources for current facts, news, links and verification. Use concise public terms.",
    }),
    ...((tools.read ?? tools.search) && {
      read: "Read the exact public HTTPS URL from the current message or supplied sources for page requests or missing evidence.",
    }),
    ...(tools.weather && {
      weather:
        "Fetch current conditions, forecasts or weather-dependent advice. Pass the named city or omit city for local. Set locationMode to home only when requested. The tool resolves location. Use its place, dates, units and provider. Ask for a city if needed. For a question about an earlier forecast use the recorded source and place. Your area means coordinates without a recorded city.",
    }),
    ...(tools.location && {
      location:
        "Resolve location anew, even on a retry or correction. Use locationMode home for saved home and forContext:true only for an intermediate step. A message alone completes this lookup. Use locationSettings for settings questions. Browser position is approximate. Handheld uses home or a named city. Never infer current whereabouts from home, history or timezone, or search the web for private locations.",
    }),
    ...(tools.memory && {
      memory:
        "Only for a direct request. Set operation to save or remove. To correct or remove a fact set replaces to the exact id from facts or a memories search. For removal return only kind, operation and replaces. Ask if ambiguous. The app checks and confirms changes in chat. Review facts in Settings, Memory.",
    }),
    ...(tools.deviceAlerts && {
      device_alert:
        "Handheld timer in seconds or one-time alarm with local 24-hour clock HH:MM and day. Clarify missing duration or AM/PM. Use adjust with signed seconds to change a running timer, including in later calls. Use replace for a requested new duration or alarm time. Set, cancel or check only on direct request. Wait for confirmation.",
    }),
  };
}

export const generatedImagePromptGuide = [
  "For a generated image, write the prompt as a short, concrete description of one finished picture.",
  "Start with the requested subjects and the action. If subjects interact, describe who does what to whom, their relative size, position and visible points of contact.",
  "Choose a viewpoint and framing that make the action easy to recognize. Give each subject a distinct silhouette and its most recognizable features.",
  "Preserve the requested style, colors, exact lettering and other details. Add only enough background to make the scene readable.",
  "Prefer two or three plain sentences. Skip generic quality tags, extra characters, and unrequested haze, sparkles or dramatic effects.",
].join(" ");

export function photoEditDescription(generative: boolean, locateFirst = false) {
  if (locateFirst)
    return generative
      ? "Revise the exact original photo by generating a change, cropping, resizing, rotating or labeling. Locate it with asset_search first."
      : "Only crop, resize, rotate or label the original photo. Locate it with asset_search first.";
  return [
    "Edit the selected photo and save a new version in Saved under Images.",
    generative
      ? "Use operation.type generate with prompt for a visual change to objects, style or background."
      : "Only these operations are available.",
    "Use crop (left,top,width,height in pixels), rotate (degrees clockwise), resize (width,height bounding box), or label (text,left,top,size,color white or black) for precise changes. Inspect dimensions before choosing coordinates.",
  ].join(" ");
}

export const assetToolDescriptions = {
  asset_search:
    "Find games, notes, photos and files by title, original request or approved document text. Return one current version per match. Ask which item when several fit.",
  asset_inspect:
    "Open the exact item. Inspect photos and PDFs directly, or read the selected note, link, or file information. With a PDF, page selects a 1-based page and visual inspects that page’s layout.",
  asset_versions:
    "List approved versions of a game, note, photo, PDF or file with numbers, summaries and exact refs. Pass next as before for older pages.",
  edit_pdf:
    "Save a revised copy of the selected PDF in Saved under Files. Use operation.type replace with find and replacement for one exact text match in a simple Sammy printable, pages with 1-based page order, rotate with degrees clockwise and optional pages, fill with a fields object keyed by exact form field names, or ocr to make an English scan searchable. Inspect the PDF before choosing pages or fields. Use a project with assetRef for designed PDF revisions that need the original working files.",
};
