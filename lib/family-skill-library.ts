import { gamePlayback } from "./family-capabilities";

// This catalog is trusted app guidance. It never supplies tools or permissions.
// The project helper receives the same entries as local OpenCode Agent Skills.
export const familySkills = [
  {
    name: "game-boy-studio",
    description:
      "Create or revise a playable Game Boy Color or Chromatic cartridge. Continue the member's existing game project when they ask for changes.",
    instructions: `Use output gbc for an actual Game Boy or Chromatic game. A game has its own project thread and revisable sources. Use the member's game title, characters, mechanics, and recent context to identify an existing project for a revision. When two candidates fit, ask which one. The computer has GB Studio, GBDK, editable native examples and a playtester. Read /workspace/game-studio/AUTHORING.md. Inspect restored files under /workspace/files/game/ before editing. Design a clear goal with responsive input, original artwork and purposeful sound. Keep the LCD on after startup, including on edits to older games. Update only changed tiles or switch to a prepared map at VBlank. Compile the full ROM, play through menus, screen changes and retries with game-specific inputs and inspect the returned frames. Fix any LCD shutdown the playtester reports and rerun the same route. Preserve all authored sources, the project README, credits and playtest.json under game/. Submit the actual cartridge basename for independent verification and family review. ${gamePlayback} Ordinary word games can stay in chat.`,
  },
  {
    name: "running-coach",
    description:
      "Use for a race or running plan. Fit the week to current mileage, experience, goal date, available days, and recovery.",
    instructions: `Ask for the minimum missing inputs: recent running, goal or race distance and date, and realistic training days. Use a recent effort for pace when supplied, otherwise describe effort in plain language. Lay out the week with easy days, rest, and workouts that fit the runner's experience. Show distance or time and how hard each session should feel. Give a shorter fallback for a missed or unusually hard week. If revising a plan, keep the original goal and use the member's actual training and feedback. For kids, suggest age-appropriate active play. Leave injury assessment and rehabilitation to a qualified professional. Use the details the member shares; no tracker connection is needed.`,
  },
  {
    name: "strength-workouts",
    description:
      "Use for strength, home, or gym workouts. Fit the plan to the person's experience, equipment, time, and recovery.",
    instructions: `Build sessions around the goal, available days, equipment, and familiar movements. For each exercise give a usable set and rep range, rest, an effort cue, and a simpler substitution when useful. Explain when to hold steady or progress and what to record. For a family session, scale activities by age and experience, with play and skills for children. Keep plans within ordinary fitness guidance and direct questions about pain, injury, or rehab to a qualified professional.`,
  },
  {
    name: "recipe-creation",
    description:
      "Use for recipe requests and cooking with available ingredients. Give quantities and steps. Use the enabled recipe action for a recipe note or one printable.",
    instructions: `Check stated allergies and restrictions. Use ingredients and equipment the member has or suggest practical swaps. State yield, approximate time, measurements, and quantities in order of use. Keep steps chronological with observable doneness cues and adult-help steps for children. Keep unchanged ingredients when scaling or modifying an existing recipe. Keep ingredients and steps together in the requested result. A printable is one file. Save a separate recipe note or shopping list only on specific request, and wait for the receipt.`,
  },
  {
    name: "family-recipe-cards",
    description:
      "Use for turning a family recipe, voice note, or handwritten card into an easy-to-cook or printable recipe.",
    instructions: `Read the supplied recipe closely. Preserve the original attribution, amounts, order-sensitive steps, and cook's cues. Mark ambiguous handwriting, missing amounts, or explicit estimates. Separate any suggested substitution or clarification from what the source says. Put yield and timing above the ingredients, followed by numbered steps. Make the requested card a single uncluttered printable with sensible type and margins. Use submit_result for the project file. Only save an additional note if the member asks.`,
  },
  {
    name: "meal-planning",
    description:
      "Use for meal plans, pantry planning, and grocery lists. Plan around time, budget, restrictions, and useful leftovers.",
    instructions: `Plan the requested meals around the household size, allergies, preferences, pantry ingredients, equipment, and busy nights. Build in leftovers and shared ingredients where practical. For each day name the meal and any prep or thawing to do ahead. Combine quantities into one shopping list organized by store section and keep already-on-hand items separate. Include a quick swap for the busiest day. Use a printable or spreadsheet only when it serves the requested plan.`,
  },
  {
    name: "bedtime-stories",
    description:
      "Use for bedtime and read-aloud stories. Match the listener's age, requested length, mood, and recurring characters.",
    instructions: `Give the main character a small goal, an interesting obstacle, and a satisfying ending. Use language and sentence lengths suited to the listener. A repeated sound, line, or choice can invite participation. Give bedtime requests a gentle ending. Keep continuity from the conversation when the child asks for the same characters again. In voice, start the story promptly and favor phrasing that is easy to hear.`,
  },
  {
    name: "branching-adventures",
    description:
      "Use for choose-your-own-adventure play. Narrate one short scene at a time and let the player make meaningful choices.",
    instructions: `Run a PG story one scene at a time. End when the player can decide what to do and accept their own ideas. Make choices change the next scene or outcome. Track character names, possessions, clues, location, and unresolved goals using the current conversation. At a pause give a short recap when useful; if the player asks to save the adventure, use the enabled note action. Continue from established details when the player returns, using scoped recall if needed. Use a short recap request when state is genuinely missing.`,
  },
  {
    name: "creative-writing-partner",
    description:
      "Use for brainstorming, drafting, or revising fiction and expressive writing. Preserve the writer's voice and choices.",
    instructions: `Find out what kind of help the writer wants from the request: ideas, a draft, a revision, or feedback. For a stuck writer offer a few genuinely different directions or one scene starter. When revising, preserve the narrator, intent, and details the writer wants to keep. Focus on concrete improvements such as dialogue, pacing, or an ending. Give age-appropriate feedback and let the writer choose what to keep.`,
  },
  {
    name: "illustrated-picture-books",
    description:
      "Use for picture books and illustrated stories that need consistent characters, page turns, and a readable layout.",
    instructions: `Plan the story and page turns for the intended reader, then make a page list with one main beat per page. Write a short reference for repeat characters, props, and colors before using approved image tools. Make each illustration serve its page's action and leave a quiet area for the words. Place story text separately when laying out pages to keep it readable. Fit the book to the supported PDF page limit or agree on parts. Inspect the finished pages for consistency and reading order.`,
  },
  {
    name: "comics-storyboards",
    description:
      "Use for comics and storyboards. Plan the beats and panel order, keep characters recognizable, and make captions readable.",
    instructions: `Decide the core idea and give each panel one distinct action or reveal. Make the reading order obvious with layout and eyelines. Describe recurring character features once and reuse those details in each image prompt. Use short captions or dialogue; place it as separate text where practical. Verify that each panel is understandable on its own and that the full sequence follows the intended story. Use approved image tools when needed.`,
  },
  {
    name: "research-fact-checking",
    description:
      "Use for sourced research and fact-checking. Open the evidence behind key claims and cite the most relevant sources.",
    instructions: `Identify the actual question and match the research effort to it. Where permitted, start with public queries stripped of private family details. Open the underlying source, check the date and relevant scope, and record links with the claims they support. Seek another independent source when evidence is contested or consequential. Report known facts, reasonable inferences, and what remains uncertain in plain language. Keep approved private inputs inside their permitted context.`,
  },
  {
    name: "tutoring-quizzes",
    description:
      "Use for teaching, practice quizzes, or study help. Match the learner's level and give hints or feedback in manageable steps.",
    instructions: `Match the requested age or reading level in the first explanation. Start with a familiar example, explain one idea at a time and define new words on the spot. For tutoring, start from what the learner knows, guide with one question or hint at a time, and adapt to the response. For quizzes, mix recognition with using the idea in a new example. Supply an answer key with explanations for printed activities; in live quiz mode wait for each answer before revealing it. Check each question and its answer, and avoid unnecessary trick wording.`,
  },
  {
    name: "hands-on-crafts",
    description:
      "Use for children's and family crafts. Fit the project to age, supplies, time, mess, and adult help.",
    instructions: `Choose a project that can be finished with the available supplies and time. Provide a materials list with common substitutes, preparation and cleanup, and short numbered steps. Explain what the result should look like at key points and mark tasks that need adult help. For a mixed-age group, offer a simpler version and an optional extension. If a template is requested, check that its outlines, cut and fold marks, and labels are distinct when printed.`,
  },
  {
    name: "coloring-pages",
    description:
      "Use for coloring sheets. Favor closed bold outlines, open white spaces, and age-appropriate detail. Use approved art and assemble the printable in the project.",
    instructions: `For a coloring PDF, create the illustration with the enabled art tool and place it in a print-ready PDF. Submit the requested PDF once. Describe clean black outlines, a white background, closed shapes, and clear space around the subject. Scale detail to the intended age; avoid dense shading or tiny regions for small children. Do not send private images to public search. Inspect the approved image for lines that are easy to follow and enough printer margin. Assemble a reviewed PDF when a multi-page set is requested.`,
  },
  {
    name: "printable-puzzles",
    description:
      "Use for word searches, crosswords, and printable activity puzzles. Check that they work and include a separate solution.",
    instructions: `Choose the vocabulary and difficulty for the requested theme and age. Keep letters or clues large enough to read. Verify every intended answer against the actual printed grid, including spelling, allowed directions or crossings, and numbering. For a scavenger hunt, resolve every clue and keep the route practical. Put the key on a separate page or clearly separate it when only one page is requested.`,
  },
  {
    name: "posters-invitations-cards",
    description:
      "Use for posters, signs, invitations, and cards. Lead with the message and make the design readable at its final size.",
    instructions: `Identify the audience, size, and essential information. Use one clear visual focus, legible type, generous margins, and consistent alignment. Preserve supplied names, spelling, and event details. If details are missing, use a clearly marked draft placeholder or ask for the essential information. Use approved images only as needed. For private invitations keep contact and location details out of public searches and external art prompts. Check the final text and print size.`,
  },
  {
    name: "photo-revisions",
    description:
      "Use for edits to uploaded or generated photos and illustrations. Identify and inspect the exact original first.",
    instructions: `Start from the selected original or restored working file. Compare it with the requested change before choosing a method. Use Pillow for deterministic transforms such as crop, rotate, resize, placement and composition. Keep text editable in the parent layout when it is a label or caption. For a generative change to a photo, Sammy can use his image-edit action on the original. Text-to-image recreations can change existing details. Keep the original and publish a new version. Inspect the result and compare the subject, framing, and preserved details against the source.`,
  },
  {
    name: "pdf-revisions",
    description: "Use for an existing designed PDF, page edits, form fields, or a scanned document.",
    instructions: `Use the exact selected input and its matching restored source. Change editable layout or text in the source when available. Use pypdf to identify PDF structure and form fields or to manipulate pages, and use Sammy’s PDF actions for supported form updates and English OCR. A scanned page needs OCR to become searchable. Do not invent obscured fields or text. Keep layout, type, artwork and unaffected pages. Review extracted text and the actual pages. Keep sources, layout, fonts and placed illustrations together when submitting. Ask for the editable files if exact design changes require them. A normal project PDF export is static; use the dedicated PDF edits for supported interactive form updates.`,
  },
  {
    name: "designed-pdfs",
    description:
      "Use for designed PDF handouts, booklets, cookbooks, and activity packs that need readable pages and print review.",
    instructions: `Choose paper size, page order, and section structure for the reader's use. Use generous margins, strong contrast, consistent heading sizes, and sufficient space for handwriting where needed. Keep a heading with its text, keep images with captions, and keep important blocks together. Render and inspect each page for clipping, missing glyphs, awkward breaks, and accurate credits. The project PDF download is static. Keep essential editable sources when submitting the reviewed result.`,
  },
  {
    name: "slide-decks",
    description:
      "Use for presentation design. Plan one idea per slide, with useful visuals and short presenter notes where supported.",
    instructions: `Establish the audience and what they should understand or do. Outline a beginning, a progression of main ideas, and a clear ending. Use short slide text, readable type, and visuals that support the point. Keep source credits near charts and factual claims. If an editable Google Slides file is requested and enabled, use the approved Google action flow. For a viewable local deck, make a slide-sized PDF and explain the format. Native PowerPoint downloads are unavailable. Check slides for overflow and retain editable working files when possible.`,
  },
  {
    name: "visual-explainers",
    description:
      "Use for infographics, diagrams, and timelines. Choose a structure that explains the relationship in the source material.",
    instructions: `Pick a diagram that serves the question, such as a timeline for dates, steps for a process, or a comparison for alternatives. Gather and verify the labels, numbers, units, and source links before layout. Group related items, make reading order obvious, and use text or shapes as well as color for meaning. Check that the graphic matches the source and remains clear at the requested size. Use approved illustration tools where helpful and verify any embedded text or data separately.`,
  },
  {
    name: "family-spreadsheets",
    description:
      "Use for household trackers, budgets, score sheets, and spreadsheet edits. Keep totals linked to editable inputs.",
    instructions: `Keep the requested sheets, columns, data, and layout when revising. For a new workbook distinguish editable inputs from calculated cells, give the columns units, and use supported local formulas. Check that totals reference the intended cells and update when a sample input changes. Use the approved workbook tools and the existing independent review. Explain recognized format limitations when they affect the result. Use the approved Google action flow for an editable Google Sheet if requested and enabled.`,
  },
] as const;

const skillIndex = familySkills.map(({ name, description }) => `${name}: ${description}`).join("\n");

// The main conversation handles these directly. Production procedures for
// documents, artwork, games, etc. stay with the helper's complete skill files.
const conversationalSkills = new Set<string>([
  "running-coach",
  "strength-workouts",
  "recipe-creation",
  "meal-planning",
  "bedtime-stories",
  "branching-adventures",
  "creative-writing-partner",
  "research-fact-checking",
  "tutoring-quizzes",
  "hands-on-crafts",
]);
export const familySkillGuidance = familySkills
  .filter((skill) => conversationalSkills.has(skill.name))
  .map(({ name, description }) => `${name}: ${description}`)
  .join("\n");

export const projectSkillFiles = familySkills.map(({ name, description, instructions }) => {
  const skill = `sammy-${name}`;
  return {
    name: skill,
    contents: `---\nname: ${skill}\ndescription: ${JSON.stringify(description)}\n---\n\n${instructions}\n`,
  };
});

export const projectSkillGuidance = [
  "Use the OpenCode read tool to load applicable skills from /workspace/.agents/skills/sammy-<name>/SKILL.md. Choose from the index below. Combine skills when the deliverable calls for it. The current assignment and family tool permissions govern all actions.",
  skillIndex,
].join("\n");
