import { familyCapabilities, handheldControls } from "./family-capabilities";
import type { profileToolAvailability } from "./family-content";
import { chatToolDescriptions } from "./tool-choice";

const chatCards = {
  web: {
    title: "Search the web",
    summary: "Find answers online and see where they came from.",
    detail:
      "Tell Sammy what you want to learn. He can look it up, explain it in simple words, and give you links to read more.",
    tip: "Try asking about something you saw in a video or heard at school. You can ask Sammy to show you a source for a surprising fact.",
    prompt:
      "Look up how NASA’s Mars rovers get power. Explain it in three short points and give me links to two sources.",
  },
  weather: {
    title: "Check the weather",
    summary: "See what the weather will be like where you live.",
    detail:
      "Tell Sammy a city and when you’ll be there. Ask if you’ll need a jacket, an umbrella, or sunscreen for your plans.",
    tip: "Try asking about soccer practice tomorrow afternoon. For forecasts near home, save your city in Settings under Location & units.",
    prompt:
      "What’s the weather in Seattle tomorrow afternoon? I want to go to the park. Tell me what I should wear.",
  },
  notes: {
    title: "Save a note",
    summary: "Keep a list or idea you want to find later.",
    detail:
      "Tell Sammy what to put in your note, or ask him to save an answer he gave you. Open Saved in the web app and choose Notes.",
    tip: "Give your note a name you’ll remember, like Beach Day. You can save a packing list, a favorite joke, or ideas for a birthday.",
    prompt: "Make a short packing list for a day at the beach and save it as a note called Beach Day.",
  },
  recipes: {
    title: "Find a recipe",
    summary: "Get a recipe for a meal or snack you like.",
    detail:
      "Tell Sammy what food you have and how many people are eating. Ask him to save the recipe and you’ll find it in Saved under Notes.",
    tip: "Tell Sammy what you can use in the kitchen. You can ask for a snack you can make without an oven or a stove.",
    prompt:
      "Give me a no-cook snack for two people using bananas, yogurt, and oats. Save the ingredients and steps as a recipe.",
  },
  recall: {
    title: "Find it again",
    summary: "Find a saved note, an earlier reply or something you said.",
    detail:
      "Sammy can look for your words in past chats and calls, or find a note in Saved. For one of Sammy’s replies, ask in the chat where he gave it.",
    tip: "Try asking for the joke, recipe, or game idea you remember. If Sammy finds more than one, share another clue to help him pick.",
    prompt: "Look for a recipe or snack idea I mentioned in a past chat or call. What did I say?",
  },
  art: {
    title: "Make a picture",
    summary: "Describe a picture and ask Sammy to draw it.",
    detail:
      "Tell Sammy who or what is in your picture, where they are, and what style to use. Look for your picture in Saved under Images.",
    tip: "Try a tiny dragon in a forest, or invent your own character. You can choose a look like a comic, a painting, or pixel art.",
    prompt:
      "Draw a tiny green dragon reading a book under a mushroom in the rain. Make it look like a colorful storybook picture.",
  },
  webImages: {
    title: "Find a picture",
    summary: "Find a real picture of something you want to see.",
    detail:
      "Name what you want to see, like a deep-sea animal or a famous painting. Sammy can save a picture and show you where it came from.",
    tip: "Find the picture in Saved under Images. Open its menu and choose Image source to see where it came from.",
    prompt: "Find a real photo of a leafy sea dragon, save it for me, and show me where it came from.",
  },
  projects: {
    title: "Start a project",
    summary: "Work with Sammy on an idea that takes several steps.",
    detail:
      "Tell Sammy what you’re making and what you want at the end. Open the project chat to see how it’s going or ask for changes.",
    tip: "You can keep talking to Sammy while he works. Finished files also appear in the chat where you asked and in Saved.",
    prompt:
      "Start a project to plan a backyard scavenger hunt for four kids. Make six clues and a separate answer key for the person hiding them.",
  },
  files: {
    title: "Read a file",
    summary: "Add a file and ask Sammy to help you understand it.",
    detail:
      "Use the paperclip in the web app to add a file to your message. Tell Sammy what you want help with, like finding the main idea or explaining a tricky part.",
    tip: "Try a handout or a story you wrote. Ask Sammy for a short summary, a list of key ideas, or a quiz to help you practice.",
    prompt:
      "Read the file I attach. Explain the main idea in three short points, then ask me one question to see if I understood it.",
  },
  charts: {
    title: "Make a chart",
    summary: "Turn a list of numbers into a picture you can read.",
    detail:
      "Give Sammy your numbers or attach a spreadsheet with the paperclip. Ask for a chart you can download. Look for the file in the project chat or in Saved under Files.",
    tip: "Try comparing books read each month, points scored in a game, or the heights of your plants. Tell Sammy what labels the chart should have.",
    prompt:
      "Make a bar chart I can download. I read 3 books in June, 5 in July, and 4 in August. Label the months and the number of books.",
  },
  code: {
    title: "Write code",
    summary: "Ask Sammy to write code for a small idea.",
    detail:
      "Tell Sammy what you want your code to do. You can read and copy it in the project, then ask him to explain or change it.",
    tip: "Start with one small thing, like a quiz or a score counter. Tell Sammy what should happen when someone gets an answer right.",
    prompt:
      "Write a simple Python quiz with three questions about space. Keep score and explain how the code checks each answer.",
  },
  pdf: {
    title: "Make a printable PDF",
    summary: "Make a page you can print, like a checklist or puzzle.",
    detail:
      "Tell Sammy what to put on the page and how you’ll use it. Download the finished PDF from Saved under Files, then print it.",
    tip: "Ask for a bingo card, a checklist, or a page for a game. Say if it needs to fit on one page or leave space to write.",
    prompt:
      "Make a one-page printable nature bingo card with a 4-by-4 grid. Fill it with things I might see on a walk.",
  },
  cartridges: {
    title: "Make a Game Boy Color game",
    summary: "Turn your idea into a game you can play in the web app.",
    detail:
      "Ask on your handheld or in the web app. Tell Sammy who you play as, what you do, and how you win. In the web app, open the game in chat or in Saved under Chromatic and press Play.",
    tip: "Start with one level and one goal, like helping a frog catch five fireflies. After you play it, tell Sammy what you want to change.",
    prompt:
      "Make a short Game Boy Color game where a frog hops across lily pads to catch five fireflies. Use the A button to jump and add a finish screen.",
  },
} as const;

export const exploreCards = {
  ...chatCards,
  handheld: {
    title: "Meet your handheld",
    summary: "Call Sammy, send a voice note or find a game.",
    detail: `${handheldControls.wake} Calls and voice notes go to your main Sammy chat.`,
    call: handheldControls.call,
    note: handheldControls.note,
    tip: handheldControls.home,
  },
  memory: {
    title: "What Sammy remembers",
    summary: "Check, fix or remove details Sammy has saved about you.",
    detail: "With automatic memory on, Sammy can learn things about you as you chat, like your dog’s name.",
    manual: "Automatic memory is off. You can still ask Sammy to remember something or change a detail.",
    off: "Memory is off. Sammy won’t save new memories. You can still check any details saved before.",
    examples: [
      "Remember that my dog’s name is Pip.",
      "What do you remember about me?",
      "My dog’s name is Pippin. Can you fix that?",
      "Forget my dog’s name.",
    ],
    check: "Give Sammy a moment, then check the chat to see if he made the change.",
    tip: "In Settings under Memory, choose a detail to edit or remove it. Removing a memory leaves your messages in chat, so Sammy can still look them up if you ask.",
  },
  alerts: {
    title: "Alarms and timers",
    summary: "Set a timer or a one-time alarm on your handheld.",
    detail:
      "In a call or voice note, try “Set a ten-minute timer” or “Set an alarm for seven tomorrow morning.” You can ask to change or cancel either one.",
    tip: "You can have one timer and one alarm at a time. Swipe left from home to check them.",
  },
  swims: {
    title: "Sammy Swims",
    summary: "Help Sammy swim through gaps and dodge fish and coral.",
    detail:
      "On your handheld, swipe right from home and tap Sammy Swims. Tap to swim up and try to make it through as many gaps as you can.",
    tip: "Space out your taps to swim through lower gaps. Stay below the surface and above the sand. If you bump into something, tap to try again.",
  },
  questions: {
    title: "Twenty Questions",
    summary: "Think of something and see if Sammy can guess it.",
    detail:
      "Swipe right from home and tap 20 Questions to start a call with Sammy. Pick a secret, say “ready,” then answer his questions out loud.",
    tip: "Try a penguin or a skateboard. You can say “yes,” “no,” “sometimes” or “I don’t know.” Sammy gets up to twenty questions, including guesses.",
  },
  hoops: {
    title: "Sammy Hoops",
    summary: "Shoot baskets and see how many you can make before time’s up.",
    detail:
      "Swipe right from home and tap Sammy Hoops. Swipe up anywhere on the court to shoot. Your first shot starts the 30-second clock.",
    tip: "The hoop stays put. Try swiping straight up. If your shot falls short, swipe a little farther or faster.",
  },
} as const;

export type ExploreCardId = keyof typeof exploreCards;

type ExplorePermissions = {
  allow_web: boolean;
  allow_images: boolean;
  allow_workspace: boolean;
  allow_weather: boolean;
  allow_location: boolean;
  memory_enabled: boolean;
  chat_ready: boolean;
  toolAvailability: ReturnType<typeof profileToolAvailability>;
};

// Use the same options on the card and when following a bookmarked Try it out link.
export function exploreStarters(profile: ExplorePermissions) {
  if (!profile.chat_ready) return new Map<string, string>();
  const configured = profile.toolAvailability;
  const enabled = new Set(
    Object.keys(
      chatToolDescriptions({
        ...configured,
        weather: configured.weather && profile.allow_weather,
        location: configured.location && profile.allow_location,
        memory: profile.memory_enabled,
        search: configured.search && profile.allow_web,
        webImages: configured.webImages && profile.allow_web,
        images: configured.images && profile.allow_images,
        pdf: configured.pdf && profile.allow_workspace,
      }),
    ),
  );
  enabled.add("recall_search");
  if (profile.allow_workspace) {
    enabled.add("project");
    enabled.add("workspace");
  }
  const starters = new Map<string, string>();
  for (const id of Object.keys(chatCards) as (keyof typeof chatCards)[]) {
    if (enabled.has(familyCapabilities[id].action)) starters.set(id, chatCards[id].prompt);
  }
  return starters;
}
