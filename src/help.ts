interface CommandHelp {
  usage: string[];
  about: string;
  /** Every option the command takes. The parser refuses all others. */
  options: Array<[option: string, meaning: string]>;
  examples: string[];
}

type Option = CommandHelp['options'][number];

const JSON_OPTION: Option = ['--json', 'Print JSON. Errors are JSON too, on stderr'];
const API_URL: Option = ['--api-url <url>', 'Use another Parsely server than https://parsely.us'];
const PRINT_OPTIONS: Option[] = [
  JSON_OPTION,
  ['--markdown, --md', 'Print Markdown'],
  ['-o, --output <file>', 'Write to a file, as JSON when its name ends in .json. "-" is stdout'],
];
const YES: Option = ['-y, --yes', 'Do not ask first. Needed with --json, and when nobody is at a terminal'];
const INPUT: Option = ['--input <file|->', 'Read the fields as JSON. Takes what `get --json` prints'];
const TEXT_FIELDS: Option[] = [
  ['--title <text>', 'Name of the recipe'],
  ['--description <text>', 'Short summary'],
  ['--servings <n>', 'How many it serves'],
];
const LIMIT: Option = ['-l, --limit <n>', 'How many to show, 1 to 20. Default: 20'];

/** `read` stands for a link or a file in place of a command. */
export const COMMANDS: Record<string, CommandHelp> = {
  read: {
    usage: ['parsely <link|file|->'],
    about: `Reads a recipe from a web page, a file or stdin ("-"). Signed in, it also saves it to
your cookbook. Each save counts toward your limit on reading, and saving a link again
normally updates the same recipe. This computer reads the page first. If that gives no
complete recipe and you are signed in, Parsely reads it.
Files can be text, Markdown, HTML, JSON, PDF and images (.jpg .png .webp .heic).
In a terminal this opens the app, unless you use an option that prints or saves.`,
    options: [
      ['-s, --save', 'Fail if the recipe cannot be saved. Without it, that is only a warning'],
      ['--no-save', 'Only read the recipe'],
      ['-f, --folder <name|id>', 'Save it in this folder. Implies --save'],
      ...PRINT_OPTIONS,
      API_URL,
    ],
    examples: [
      'parsely https://example.com/pancakes --json',
      'parsely grandma.jpg --folder Family --json',
      'cat notes.txt | parsely - --no-save --markdown',
    ],
  },
  login: {
    usage: ['parsely login'],
    about: `Signs in with an API key. Opens the page where you create one: choose Full access, copy
the key and paste it here. A key piped in on stdin works too. The key is stored on this
computer and only sent to the server it was made for. PARSELY_API_KEY is used instead
when it is set.`,
    options: [['--no-browser', 'Print the link to the API keys page, but do not open it'], API_URL],
    examples: ['parsely login', 'parsely login < key.txt'],
  },
  logout: {
    usage: ['parsely logout'],
    about: 'Removes the stored API key from this computer.',
    options: [],
    examples: ['parsely logout'],
  },
  status: {
    usage: ['parsely status'],
    about: 'Shows whether you are signed in, what the key may do and when it expires. Exits 1 when\nyou are signed out.',
    options: [JSON_OPTION, API_URL],
    examples: ['parsely status --json'],
  },
  list: {
    usage: ['parsely list'],
    about: 'Lists the recipes in your cookbook, one page at a time.',
    options: [
      ['-f, --folder <name|id>', 'Only this folder'],
      ['--favorites', 'Only favorites'],
      ['--pinned', 'Only pinned recipes. Use one of these three at a time'],
      LIMIT,
      ['--cursor <c>', 'Next page: `nextCursor` of the page before'],
      ...PRINT_OPTIONS,
      API_URL,
    ],
    examples: ['parsely list --folder Weeknight --json'],
  },
  search: {
    usage: ['parsely search <words>'],
    about: `Finds recipes that contain every word, in the title, description, tags, ingredients or
steps. There is no next page, so use fewer, more distinctive words to find the rest.`,
    options: [LIMIT, ...PRINT_OPTIONS, API_URL],
    examples: ['parsely search lemon chicken --json'],
  },
  get: {
    usage: ['parsely get <recipeId>'],
    about: 'Shows one recipe from your cookbook. In a terminal it opens the app, unless you use an\noption that prints.',
    options: [...PRINT_OPTIONS, API_URL],
    examples: ['parsely get rec_123 --json', 'parsely get rec_123 --output soup.md'],
  },
  create: {
    usage: ['parsely create --title <text> --ingredient <line>... --step <line>...', 'parsely create --input <file|->'],
    about: 'Adds a recipe you wrote to your cookbook. It is private to you. Options win over --input.',
    options: [
      ...TEXT_FIELDS,
      ['--ingredient <line>', 'One ingredient. Repeat it for each line, in order'],
      ['--step <line>', 'One step. Repeat it for each step, in order'],
      ['--prep-time <minutes>', 'Preparation time'],
      ['--cook-time <minutes>', 'Cooking time'],
      ['--total-time <minutes>', 'Total time'],
      ['--tag <tag>', 'Repeat it for each tag'],
      ['--source-notes <text>', 'Where the recipe is from'],
      ['-f, --folder <name|id>', 'Put it in this folder'],
      INPUT,
      JSON_OPTION,
      API_URL,
    ],
    examples: [
      'parsely create --title Toast --ingredient "2 slices bread" --step "Toast it." --json',
      'parsely get rec_123 --json | jq \'.title = "Vegan soup"\' | parsely create --input - --json',
    ],
  },
  edit: {
    usage: ['parsely edit <recipeId> [fields]', 'parsely edit <recipeId> --input <file|->'],
    about: `Changes the text of a recipe. Options win over --input. An empty text clears a field.
--ingredient and --step replace the whole list, so they need the revision you read. Lines
that change or are new lose their section.`,
    options: [
      ...TEXT_FIELDS,
      ['--notes <text>', 'Notes of the recipe'],
      ['--personal-notes <text>', 'Your own notes'],
      ['--ingredient <line>', 'One ingredient. Repeat it for each line of the new list'],
      ['--step <line>', 'One step. Repeat it for each step of the new list'],
      ['--revision <r>', '`revision` from `get --json`. The edit fails if the recipe changed since'],
      INPUT,
      JSON_OPTION,
      API_URL,
    ],
    examples: [
      'parsely edit rec_123 --title "Better soup" --json',
      'parsely get rec_123 --json | jq \'.ingredients[0].text = "2 onions"\' | parsely edit rec_123 --input - --json',
    ],
  },
  favorite: {
    usage: ['parsely favorite <recipeId> [--off]'],
    about: 'Marks a recipe as a favorite.',
    options: [['--off', 'Take the mark away'], JSON_OPTION, API_URL],
    examples: ['parsely favorite rec_123 --json', 'parsely favorite rec_123 --off --json'],
  },
  pin: {
    usage: ['parsely pin <recipeId> [--off]'],
    about: 'Pins a recipe to the top of your cookbook.',
    options: [['--off', 'Unpin it'], JSON_OPTION, API_URL],
    examples: ['parsely pin rec_123 --json', 'parsely pin rec_123 --off --json'],
  },
  move: {
    usage: ['parsely move <recipeId> --folder <name|id>', 'parsely move <recipeId> --no-folder'],
    about: 'Puts a recipe in a folder, or takes it out of its folder.',
    options: [
      ['-f, --folder <name|id>', 'The folder'],
      ['--no-folder', 'Out of every folder: only in All Recipes'],
      JSON_OPTION,
      API_URL,
    ],
    examples: ['parsely move rec_123 --folder Weeknight --json'],
  },
  remove: {
    usage: ['parsely remove <recipeId> [--yes]'],
    about: 'Deletes a recipe from your cookbook. This cannot be undone.',
    options: [YES, JSON_OPTION, API_URL],
    examples: ['parsely remove rec_123 --yes --json'],
  },
  folders: {
    usage: [
      'parsely folders',
      'parsely folders create <name>',
      'parsely folders rename <name|id> <new name>',
      'parsely folders delete <name|id> [--yes]',
    ],
    about: 'Lists or changes your folders. Deleting a folder keeps its recipes, but cannot be undone.\nQuote names that contain spaces.',
    options: [YES, JSON_OPTION, API_URL],
    examples: ['parsely folders --json', 'parsely folders create "Week night" --json'],
  },
  guide: {
    usage: ['parsely guide'],
    about: 'Prints a short guide for scripts and AI agents: commands, JSON, exit codes and rules.',
    options: [],
    examples: ['parsely guide'],
  },
  help: { usage: ['parsely help [command]'], about: 'Explains one command.', options: [], examples: ['parsely help edit'] },
  version: { usage: ['parsely version'], about: 'Prints the version.', options: [], examples: ['parsely version'] },
};

/** The option names in a line such as "-o, --output <file>". */
export function optionNames(command: string): string[] {
  return COMMANDS[command]!.options.map(([option]) => /--[\w-]+/.exec(option)![0]);
}

export function usageLine(command: string): string {
  return `Usage: ${COMMANDS[command]!.usage.join('\n       ')}`;
}

const OVERVIEW = `Parsely reads recipes from links and files, and keeps them in your cookbook.

  parsely                          Open the full-screen app
  parsely <link|file|->            Read a recipe. Signed in, it is saved too
  parsely login | logout | status  Sign in with an API key, sign out, or check
  parsely list | search <words>    Find recipes in your cookbook
  parsely get <id>                 Show one recipe
  parsely create | edit <id>       Write a recipe, or change one
  parsely favorite | pin <id>      Mark a recipe. --off takes the mark away
  parsely move | remove <id>       Put a recipe in a folder, or delete it
  parsely folders                  List, create, rename or delete folders
  parsely guide                    How scripts and AI agents use Parsely

  --json      Print JSON, also for errors     --no-save  Read without saving
  --markdown  Print Markdown                  --save     Fail if it is not saved
  --output    Write to a file                 --version  Print the version

Exit codes: 0 done, 1 failed, 2 wrong command, 3 not signed in or no access,
4 not found, 5 conflict, 6 temporary, try again later.

More: parsely help <command>, or parsely help read for links and files.`;

export function helpText(topic?: string): string {
  if (topic === undefined) return OVERVIEW;
  const { about, options, examples } = COMMANDS[topic]!;
  const width = Math.max(0, ...options.map(([option]) => option.length));
  return [
    about,
    usageLine(topic),
    ...(options.length > 0
      ? [`Options:\n${options.map(([option, meaning]) => `  ${option.padEnd(width)}  ${meaning}`).join('\n')}`]
      : []),
    `Example${examples.length === 1 ? '' : 's'}:\n${examples.map((example) => `  ${example}`).join('\n')}`,
  ].join('\n\n');
}
