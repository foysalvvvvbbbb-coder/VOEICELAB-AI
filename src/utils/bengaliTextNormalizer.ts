/**
 * Systematic Bengali Text Normalization & Phonetic Preparation for Zero-Shot Neural TTS.
 *
 * Designed strictly for normalizing the synthesis input string sent to neural TTS models
 * (CosyVoice3 Bengali, IndicF5, etc.) while preserving the user's original display/SRT script.
 *
 * Addresses root causes of Bengali & mixed bn-en mispronunciation:
 *  1. Unicode NFC + decomposed vowel/nukta/chandrabindu repair & invisible-char hygiene.
 *  2. Bengali & ASCII numerals, currency (৳/$/₹/€/£), percentages, units (km/kg/GB/min/hr/°C),
 *     phone numbers, ordinals, clock times, and natural Bengali year phrasing.
 *  3. Clean Bengali phonetic spelling for inline English words, tech terms, Arabic/Latin phrases,
 *     and technical acronyms—strictly WITHOUT artificial `-স` hyphen splits or spurious trailing
 *     viramas empirically proven to cause G2P pauses or hallucinations on CosyVoice3.
 *  4. Natural spoken punctuation & breath-pause cadence hygiene (`।`, commas for colons/parens).
 *  5. Safe & idempotent on unseen Bengali words, Tatsama/Sanskrit words, and native prose.
 */

const BENGALI_TO_ASCII_DIGITS: Record<string, string> = {
  '০': '0',
  '১': '1',
  '২': '2',
  '৩': '3',
  '৪': '4',
  '৫': '5',
  '৬': '6',
  '৭': '7',
  '৮': '8',
  '৯': '9'
};

const BENGALI_SINGLE_DIGIT_WORDS: Record<string, string> = {
  '0': 'শূন্য',
  '1': 'এক',
  '2': 'দুই',
  '3': 'তিন',
  '4': 'চার',
  '5': 'পাঁচ',
  '6': 'ছয়',
  '7': 'সাত',
  '8': 'আট',
  '9': 'নয়'
};

const BENGALI_0_TO_99: string[] = [
  'শূন্য', 'এক', 'দুই', 'তিন', 'চার', 'পাঁচ', 'ছয়', 'সাত', 'আট', 'নয়',
  'দশ', 'এগারো', 'বারো', 'তেরো', 'চৌদ্দ', 'পনেরো', 'ষোলো', 'সতেরো', 'আঠারো', 'উনিশ',
  'বিশ', 'একুশ', 'বাইশ', 'তেইশ', 'চব্বিশ', 'পঁচিশ', 'ছাব্বিশ', 'সাতাশ', 'আটাশ', 'ঊনত্রিশ',
  'ত্রিশ', 'একত্রিশ', 'বত্রিশ', 'তেত্রিশ', 'চৌত্রিশ', 'পঁয়ত্রিশ', 'ছত্রিশ', 'সাঁইত্রিশ', 'আটত্রিশ', 'ঊনচল্লিশ',
  'চল্লিশ', 'একচল্লিশ', 'বিয়াল্লিশ', 'তেতাল্লিশ', 'চুয়াল্লিশ', 'পঁয়তাল্লিশ', 'ছেচল্লিশ', 'সাতচল্লিশ', 'আটচল্লিশ', 'ঊনপঞ্চাশ',
  'পঞ্চাশ', 'একান্ন', 'বায়ান্ন', 'তেপ্পান্ন', 'চুয়ান্ন', 'পঞ্চান্ন', 'ছাপ্পান্ন', 'সাতান্ন', 'আটান্ন', 'ঊনষাট',
  'ষাট', 'একষট্টি', 'বাষট্টি', 'তেষট্টি', 'চৌষট্টি', 'পঁয়ষট্টি', 'ছেষট্টি', 'সাতষট্টি', 'আটষট্টি', 'ঊনসত্তর',
  'সত্তর', 'একাত্তর', 'বাহাত্তর', 'তিয়াত্তর', 'চুয়াত্তর', 'পঁচাত্তর', 'ছিয়াত্তর', 'সাতাত্তর', 'আটাত্তর', 'ঊনআশি',
  'আশি', 'একাশি', 'বিরাশি', 'তিরাশি', 'চুরাশি', 'পঁচাশি', 'ছিয়াশি', 'সাতাশি', 'আটাশি', 'ঊননব্বই',
  'নব্বই', 'একানব্বই', 'বিরানব্বই', 'তিরানব্বই', 'চুরানব্বই', 'পঁচানব্বই', 'ছিয়ানব্বই', 'সাতানব্বই', 'আটানব্বই', 'নিরানব্বই'
];

const BENGALI_ORDINALS: Record<string, string> = {
  '১ম': 'প্রথম',
  '২য়': 'দ্বিতীয়',
  '২য়': 'দ্বিতীয়',
  '৩য়': 'তৃতীয়',
  '৩য়': 'তৃতীয়',
  '৪র্থ': 'চতুর্থ',
  '৫ম': 'পঞ্চম',
  '৬ষ্ঠ': 'ষষ্ঠ',
  '৭ম': 'সপ্তম',
  '৮ম': 'অষ্টম',
  '৯ম': 'নবম',
  '১০ম': 'দশম',
  '1st': 'ফার্স্ট',
  '2nd': 'সেকেন্ড',
  '3rd': 'থার্ড'
};

function toAsciiDigits(raw: string): string {
  return raw.replace(/[০-৯]/g, (ch) => BENGALI_TO_ASCII_DIGITS[ch] ?? ch);
}

export function integerToBengaliWords(numInput: number): string {
  if (!Number.isFinite(numInput) || numInput < 0) return String(numInput);
  const n = Math.floor(numInput);
  if (n < 100) return BENGALI_0_TO_99[n];

  // Read very long codes (> 999,999,999) digit by digit to avoid distortion
  if (n > 999_999_999) {
    return String(n)
      .split('')
      .map((d) => BENGALI_SINGLE_DIGIT_WORDS[d] ?? d)
      .join(' ');
  }

  const parts: string[] = [];
  let rem = n;

  const koti = Math.floor(rem / 10_000_000);
  if (koti > 0) {
    parts.push(`${integerToBengaliWords(koti)} কোটি`);
    rem %= 10_000_000;
  }

  const lakh = Math.floor(rem / 100_000);
  if (lakh > 0) {
    parts.push(`${BENGALI_0_TO_99[lakh]} লক্ষ`);
    rem %= 100_000;
  }

  const hajar = Math.floor(rem / 1000);
  if (hajar > 0) {
    parts.push(`${BENGALI_0_TO_99[hajar]} হাজার`);
    rem %= 1000;
  }

  const shata = Math.floor(rem / 100);
  if (shata > 0) {
    parts.push(`${BENGALI_0_TO_99[shata]}শো`);
    rem %= 100;
  }

  if (rem > 0) {
    parts.push(BENGALI_0_TO_99[rem]);
  }

  return parts.join(' ').trim();
}

function yearToBengaliWords(rawYear: string): string {
  const ascii = toAsciiDigits(rawYear.trim());
  const y = parseInt(ascii, 10);
  if (!Number.isFinite(y)) return rawYear;
  if (y >= 1100 && y <= 1999) {
    const century = Math.floor(y / 100);
    const tail = y % 100;
    const centuryWord = `${BENGALI_0_TO_99[century]}শো`;
    return tail === 0 ? centuryWord : `${centuryWord} ${BENGALI_0_TO_99[tail]}`;
  }
  return integerToBengaliWords(y);
}

function numericTokenToBengaliWords(rawToken: string): string {
  const ascii = toAsciiDigits(rawToken.replace(/,/g, ''));
  if (!/^\d+(?:\.\d+)?$/.test(ascii)) return rawToken;

  if (ascii.includes('.')) {
    const [intPart, fracPart] = ascii.split('.');
    const intNum = parseInt(intPart, 10);
    const intWords = Number.isFinite(intNum) ? integerToBengaliWords(intNum) : intPart;
    const fracWords = fracPart
      .split('')
      .map((d) => BENGALI_SINGLE_DIGIT_WORDS[d] ?? d)
      .join(' ');
    return `${intWords} দশমিক ${fracWords}`.trim();
  }

  // Leading zeros like "017..." -> read digit-by-digit cleanly
  if (ascii.length > 1 && ascii.startsWith('0')) {
    return ascii
      .split('')
      .map((d) => BENGALI_SINGLE_DIGIT_WORDS[d] ?? d)
      .join(' ');
  }

  const intNum = parseInt(ascii, 10);
  return integerToBengaliWords(intNum);
}

/**
 * Repairs legacy artificial `-স` hyphenation or broken orthographic forms ONLY when
 * they harm neural G2P cadence, without mutating valid native Bengali words.
 * Empirically verified on CosyVoice3: plain Bengali loanword spelling (`রুলস`, `অ্যাপস`,
 * `থিংকিং`, `ভয়েসল্যাব`) pronounces cleanly as intended without pauses or distortions.
 */
const LOANWORD_PHONETIC_REPAIRS: Record<string, string> = {
  'রুল-স': 'রুলস',
  'রুল্স': 'রুলস',
  'টুল-স': 'টুলস',
  'টুল্স': 'টুলস',
  'ফাইল-স': 'ফাইলস',
  'ফাইল্স': 'ফাইলস',
  'টিপ-স': 'টিপস',
  'টিপ্স': 'টিপস',
  'নোট-স': 'নোটস',
  'নোট্স': 'নোটস',
  'অ্যাপ-স': 'অ্যাপস',
  'অ্যাপ্স': 'অ্যাপস',
  'লিংক-স': 'লিংকস',
  'থিং-কিং': 'থিংকিং',
  'ভয়েস-ল্যাব': 'ভয়েসল্যাব',
  'ভয়েস-ল্যাব': 'ভয়েসল্যাব',
  'ভয়েস-ওভার': 'ভয়েসওভার',
  'ভয়েস-ওভার': 'ভয়েসওভার'
};

/**
 * Native Bengali words retained strictly untouched regardless of downstream passes.
 */
export const NATIVE_BENGALI_SYLLABLE_WHITELIST = new Set<string>([
  'অলস', 'নিরস', 'সরস', 'পরস', 'কলস', 'অবস', 'সাহস', 'দিবস', 'মানস', 'তাপস',
  'রস', 'বস', 'দস', 'যশ', 'আস', 'বাস', 'মাস', 'হাঁস', 'হাস', 'ঘাস',
  'ফাঁস', 'শ্বাস', 'ত্রাস', 'গ্রাস', 'কৈলাস', 'বিলাস', 'নিবাস', 'প্রবাস', 'সুবাস',
  'উদাস', 'উচ্ছ্বাস', 'বিশ্বাস', 'নিঃশ্বাস', 'আকাশ', 'বাতাস', 'ইতিহাস', 'অভ্যাস',
  'প্রকাশ', 'বিকাশ', 'উপন্যাস', 'বিন্যাস', 'সন্ন্যাস', 'সন্ত্রাস', 'নৈরাশ', 'হতাশ',
  'পলাশ', 'তুলসী', 'আভাস', 'আশ', 'পাশ', 'লাশ', 'নাশ', 'চাষ', 'দাস',
  'বেলাস', 'লালস', 'উৎস', 'বৎস', 'কুৎস', 'কংস', 'বংশ', 'মাংস', 'ধ্বংস', 'হংস',
  'মৎস', 'বয়স', 'বয়স', 'পয়স', 'পয়স', 'নীরস', 'ক্ষুধার্স', 'আসলে', 'তাহলে',
  'হলো', 'হইলো', 'অধ্যাপক', 'ব্যবহার', 'অবিচ্ছেদ্য', 'সংবেদনশীলতা', 'প্রযুক্তিগত',
  'সামান্য', 'গুরুত্বপূর্ণ', 'পরিস্থিতি', 'মানুষের', 'রুলস', 'টুলস', 'ফাইলস'
]);

/**
 * High-frequency inline English words, common Arabic-English phrases, and technical
 * acronyms appearing in mixed Bengali-English sentences, mapped cleanly to natural
 * Bengali phonetic orthography without disruptive internal hyphens.
 */
const ENGLISH_WORD_TO_BENGALI_PHONETIC: Record<string, string> = {
  ai: 'এ আই',
  api: 'এ পি আই',
  apis: 'এ পি আইগুলো',
  tts: 'টি টি এস',
  asr: 'এ এস আর',
  srt: 'এস আর টি',
  wav: 'ওয়েভ',
  mp3: 'এম পি থ্রি',
  pdf: 'পি ডি এফ',
  gpu: 'জি পি ইউ',
  cpu: 'সি পি ইউ',
  dsp: 'ডি এস পি',
  eq: 'ই কিউ',
  url: 'ইউ আর এল',
  ui: 'ইউ আই',
  ux: 'ইউ এক্স',
  usb: 'ইউ এস বি',
  gb: 'জিবি',
  mb: 'এমবি',
  tb: 'টিবি',
  kb: 'কেবি',
  km: 'কিলোমিটার',
  kg: 'কেজি',
  ml: 'মিলিলিটার',
  app: 'অ্যাপ',
  apps: 'অ্যাপস',
  voicelab: 'ভয়েসল্যাব',
  voiceover: 'ভয়েসওভার',
  studio: 'স্টুডিও',
  audio: 'অডিও',
  voice: 'ভয়েস',
  voices: 'ভয়েসেস',
  clone: 'ক্লোন',
  cloned: 'ক্লোনড',
  cloning: 'ক্লোনিং',
  neural: 'নিউরাল',
  model: 'মডেল',
  models: 'মডেলস',
  cloud: 'ক্লাউড',
  server: 'সার্ভার',
  system: 'সিস্টেম',
  systems: 'সিস্টেমস',
  file: 'ফাইল',
  files: 'ফাইলস',
  folder: 'ফোল্ডার',
  database: 'ডেটাবেস',
  algorithm: 'অ্যালগরিদম',
  rule: 'রুল',
  rules: 'রুলস',
  tool: 'টুল',
  tools: 'টুলস',
  tip: 'টিপ',
  tips: 'টিপস',
  note: 'নোট',
  notes: 'নোটস',
  step: 'স্টেপ',
  steps: 'স্টেপস',
  update: 'আপডেট',
  updates: 'আপডেটস',
  upgrade: 'আপগ্রেড',
  setting: 'সেটিং',
  settings: 'সেটিংস',
  feature: 'ফিচার',
  features: 'ফিচার্স',
  export: 'এক্সপোর্ট',
  import: 'ইমপোর্ট',
  download: 'ডাউনলোড',
  upload: 'আপলোড',
  save: 'সেভ',
  saved: 'সেভড',
  profile: 'প্রোফাইল',
  profiles: 'প্রোফাইলস',
  youtube: 'ইউটিউব',
  facebook: 'ফেইসবুক',
  instagram: 'ইনস্টাগ্রাম',
  whatsapp: 'হোয়াটসঅ্যাপ',
  google: 'গুগল',
  chrome: 'ক্রোম',
  android: 'অ্যান্ড্রয়েড',
  iphone: 'আইফোন',
  colab: 'কোল্যাব',
  laptop: 'ল্যাপটপ',
  computer: 'কম্পিউটার',
  keyboard: 'কীবোর্ড',
  mouse: 'মাউস',
  headphone: 'হেডফোন',
  microphone: 'মাইক্রোফোন',
  speaker: 'স্পিকার',
  camera: 'ক্যামেরা',
  battery: 'ব্যাটারি',
  screen: 'স্ক্রিন',
  network: 'নেটওয়ার্ক',
  browser: 'ব্রাউজার',
  video: 'ভিডিও',
  videos: 'ভিডিওস',
  podcast: 'পডকাস্ট',
  episode: 'এপিসোড',
  channel: 'চ্যানেল',
  subscribe: 'সাবস্ক্রাইব',
  comment: 'কমেন্ট',
  comments: 'কমেন্টস',
  message: 'মেসেজ',
  script: 'স্ক্রিপ্ট',
  scripts: 'স্ক্রিপ্টস',
  text: 'টেক্সট',
  subtitle: 'সাবটাইটেল',
  subtitles: 'সাবটাইটেলস',
  english: 'ইংলিশ',
  bengali: 'বেঙ্গলি',
  bangla: 'বাংলা',
  hindi: 'হিন্দি',
  hello: 'হ্যালো',
  hi: 'হাই',
  welcome: 'ওয়েলকাম',
  thank: 'থ্যাংক',
  thanks: 'থ্যাংকস',
  you: 'ইউ',
  please: 'প্লিজ',
  sorry: 'সরি',
  ok: 'ওকে',
  okay: 'ওকে',
  yes: 'ইয়েস',
  no: 'নো',
  live: 'লাইভ',
  online: 'অনলাইন',
  offline: 'অফলাইন',
  free: 'ফ্রি',
  pro: 'প্রো',
  plus: 'প্লাস',
  mode: 'মোড',
  check: 'চেক',
  test: 'টেস্ট',
  demo: 'ডেমো',
  quality: 'কোয়ালিটি',
  sound: 'সাউন্ড',
  clear: 'ক্লিয়ার',
  natural: 'ন্যাচারাল',
  fast: 'ফাস্ট',
  speed: 'স্পিড',
  data: 'ডেটা',
  user: 'ইউজার',
  users: 'ইউজারস',
  login: 'লগইন',
  account: 'অ্যাকাউন্ট',
  password: 'পাসওয়ার্ড',
  project: 'প্রজেক্ট',
  team: 'টিম',
  class: 'ক্লাস',
  code: 'কোড',
  link: 'লিংক',
  links: 'লিংকস',
  page: 'পেজ',
  home: 'হোম',
  version: 'ভার্সন',
  prompt: 'প্রম্পট',
  email: 'ইমেইল',
  phone: 'ফোন',
  mobile: 'মোবাইল',
  device: 'ডিভাইস',
  devices: 'ডিভাইসেস',
  internet: 'ইন্টারনেট',
  software: 'সফটওয়্যার',
  hardware: 'হার্ডওয়্যার',
  social: 'সোশ্যাল',
  media: 'মিডিয়া',
  calculator: 'ক্যালকুলেটর',
  thinking: 'থিংকিং',
  gym: 'জিম',
  problem: 'প্রবলেম',
  problems: 'প্রবলেমস',
  solve: 'সলভ',
  training: 'ট্রেনিং',
  brain: 'ব্রেইন',
  focus: 'ফোকাস',
  idea: 'আইডিয়া',
  ideas: 'আইডিয়াস',
  logic: 'লজিক',
  skill: 'স্কিল',
  skills: 'স্কিলস',
  story: 'স্টোরি',
  time: 'টাইম',
  minute: 'মিনিট',
  minutes: 'মিনিটস',
  second: 'সেকেন্ড',
  seconds: 'সেকেন্ডস',
  hour: 'আওয়ার',
  hours: 'আওয়ার্স',
  percent: 'পার্সেন্ট',
  inshallah: 'ইনশাআল্লাহ',
  mashallah: 'মাশাআল্লাহ',
  alhamdulillah: 'আলহামদুলিল্লাহ',
  subhanallah: 'সুবহানাল্লাহ',
  assalamu: 'আসসালামু',
  alaikum: 'আলাইকুম',
  ai4bharat: 'এ আই ফোর ভারত',
  office: 'অফিস',
  meeting: 'মিটিং',
  report: 'রিপোর্ট',
  client: 'ক্লায়েন্ট',
  busy: 'বিজি',
  ready: 'রেডি',
  actually: 'অ্যাকচুয়ালি',
  basically: 'বেসিক্যালি',
  serious: 'সিরিয়াস',
  normal: 'নরমাল',
  simple: 'সিম্পল',
  perfect: 'পারফেক্ট',
  important: 'ইম্পর্ট্যান্ট',
  morning: 'মর্নিং',
  evening: 'ইভিনিং',
  night: 'নাইট',
  call: 'কল',
  schedule: 'শিডিউল',
  deadline: 'ডেডলাইন',
  present: 'প্রেজেন্ট',
  presentation: 'প্রেজেন্টেশন',
  feedback: 'ফিডব্যাক',
  discussion: 'ডিসকাশন',
  decision: 'ডিসিশন',
  session: 'সেশন',
  question: 'কোয়েশ্চন',
  information: 'ইনফরমেশন',
  version2: 'ভার্সন টু'
};

const LATIN_LETTER_NAMES_BN: Record<string, string> = {
  a: 'এ',
  b: 'বি',
  c: 'সি',
  d: 'ডি',
  e: 'ই',
  f: 'এফ',
  g: 'জি',
  h: 'এইচ',
  i: 'আই',
  j: 'জে',
  k: 'কে',
  l: 'এল',
  m: 'এম',
  n: 'এন',
  o: 'ও',
  p: 'পি',
  q: 'কিউ',
  r: 'আর',
  s: 'এস',
  t: 'টি',
  u: 'ইউ',
  v: 'ভি',
  w: 'ডাব্লিউ',
  x: 'এক্স',
  y: 'ওয়াই',
  z: 'জেড'
};

/**
 * Syllable-level transliterator for unseen inline English words inside
 * Bengali sentences when not explicitly mapped in ENGLISH_WORD_TO_BENGALI_PHONETIC.
 */
function transliterateGenericEnglishWordToBengali(word: string): string {
  const lower = word.toLowerCase();
  if (!lower) return word;

  // All-uppercase acronyms (e.g. "HD", "CPU", "LLM", "SDK") or <=3-char consonant abbreviations -> spell letters
  if (/^[A-Z]{2,5}$/.test(word) || (/^[a-z]{2,3}$/.test(lower) && !/[aeiou]/.test(lower))) {
    return lower
      .split('')
      .map((ch) => LATIN_LETTER_NAMES_BN[ch] || ch)
      .join(' ');
  }

  let s = lower;

  // Drop silent trailing 'e' after consonant cluster when stem has earlier vowel (make -> mak, code -> cod)
  if (s.length >= 4 && /[aeiouy][^aeiouy]e$/.test(s) && !/(?:ee|ie|oe|ue|ye)$/.test(s)) {
    s = s.slice(0, -1);
  }

  // Handle word-initial silent clusters & s-clusters cleanly
  s = s
    .replace(/^kn/, 'ন')
    .replace(/^wr/, 'র')
    .replace(/^wh/, 'হোয়')
    .replace(/^st/, 'স্ট')
    .replace(/^sp/, 'স্প')
    .replace(/^sk/, 'স্ক')
    .replace(/^sm/, 'স্ম')
    .replace(/^sn/, 'স্ন')
    .replace(/^sl/, 'স্ল')
    .replace(/^sc(?=[aou])/, 'স্ক')
    .replace(/^sc(?=[eiy])/, 'স');

  // Common suffix & digraph phonetic replacements (order matters)
  const rules: Array<[RegExp, string]> = [
    [/tion\b/g, 'শন'],
    [/sion\b/g, 'শন'],
    [/ture\b/g, 'চার'],
    [/ment\b/g, 'মেন্ট'],
    [/ness\b/g, 'নেস'],
    [/able\b/g, '্যাবল'],
    [/ible\b/g, 'িবল'],
    [/ary\b/g, 'ারি'],
    [/ory\b/g, 'োরি'],
    [/ly\b/g, 'লি'],
    [/ty\b/g, 'টি'],
    [/ing\b/g, 'ইং'],
    [/ed\b/g, 'ড'],
    [/er\b/g, 'ার'],
    [/igh/g, 'াই'],
    [/tch/g, 'চ'],
    [/dge/g, 'জ'],
    [/ck/g, 'ক'],
    [/sh/g, 'শ'],
    [/ch/g, 'চ'],
    [/th/g, 'থ'],
    [/ph/g, 'ফ'],
    [/ng/g, 'ং'],
    [/qu/g, 'কোয়'],
    [/oo/g, 'উ'],
    [/ee/g, 'ই'],
    [/ea/g, 'ই'],
    [/oa/g, 'ো'],
    [/ai/g, 'এ'],
    [/ay/g, 'এ'],
    [/ei/g, 'েই'],
    [/ie/g, 'ি'],
    [/oi/g, 'অয়'],
    [/oy/g, 'অয়'],
    [/ou/g, 'আউ'],
    [/ow/g, 'াও'],
    [/ue/g, 'উ'],
    [/c(?=[eiy])/g, 'স'],
    [/c/g, 'ক'],
    [/g(?=[eiy])/g, 'জ'],
    [/x/g, 'ক্স'],
    [/a/g, '্যা'],
    [/e/g, 'ে'],
    [/i/g, 'ি'],
    [/o/g, 'ো'],
    [/u/g, 'ু'],
    [/y/g, 'য়'],
    [/b/g, 'ব'],
    [/d/g, 'ড'],
    [/f/g, 'ফ'],
    [/g/g, 'গ'],
    [/h/g, 'হ'],
    [/j/g, 'জ'],
    [/k/g, 'ক'],
    [/l/g, 'ল'],
    [/m/g, 'ম'],
    [/n/g, 'ন'],
    [/p/g, 'প'],
    [/r/g, 'র'],
    [/s/g, 'স'],
    [/t/g, 'ট'],
    [/v/g, 'ভ'],
    [/w/g, 'ও'],
    [/z/g, 'জ']
  ];

  // Clean word-initial vowels before applying generic vowel kar rules
  s = s
    .replace(/^a/g, 'আ')
    .replace(/^e/g, 'এ')
    .replace(/^i/g, 'ই')
    .replace(/^o/g, 'ও')
    .replace(/^u/g, 'উ');

  for (const [pattern, repl] of rules) {
    s = s.replace(pattern, repl);
  }
  // Collapse accidental doubled English geminate consonants in generic transliteration (ff->ফ, ss->স, tt->ট, ll->ল)
  s = s.replace(/([কগচজটডতদপবফভমরলসশহ])\1+/g, '$1');
  // Repair accidental kar without consonant host
  s = s
    .replace(/([আএিোুা-ৌ\s]|^)্যা/g, '$1অ্যা')
    .replace(/([আএিোুা-ৌ\s]|^)ে/g, '$1এ')
    .replace(/([আএিোুা-ৌ\s]|^)ি/g, '$1ই')
    .replace(/([আএিোুা-ৌ\s]|^)ো/g, '$1ও')
    .replace(/([আএিোুা-ৌ\s]|^)ু/g, '$1উ');
  return s;
}

function transliterateEnglishTokenToBengali(token: string): string {
  // Handle version tags like v3.3.0
  if (/^v\d+(?:\.\d+)*$/i.test(token)) {
    const rest = token
      .slice(1)
      .split('.')
      .map((p) => numericTokenToBengaliWords(p))
      .join(' দশমিক ');
    return `ভার্সন ${rest}`;
  }
  // Handle alpha+digit tokens like 4K, 5G
  const numAlphaMatch = token.match(/^(\d+)([A-Za-z]{1,4})$/);
  if (numAlphaMatch) {
    const numWords = numericTokenToBengaliWords(numAlphaMatch[1]);
    const unitKey = numAlphaMatch[2].toLowerCase();
    const unitWord =
      ENGLISH_WORD_TO_BENGALI_PHONETIC[unitKey] ||
      numAlphaMatch[2]
        .toLowerCase()
        .split('')
        .map((c) => LATIN_LETTER_NAMES_BN[c] || c)
        .join(' ');
    return `${numWords} ${unitWord}`;
  }

  const cleanKey = token.toLowerCase();
  if (ENGLISH_WORD_TO_BENGALI_PHONETIC[cleanKey]) {
    return ENGLISH_WORD_TO_BENGALI_PHONETIC[cleanKey];
  }
  // Split hyphenated or CamelCase tokens (e.g. VoiceLab -> Voice + Lab)
  const camelParts = token
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[-_\s]+/)
    .filter(Boolean);
  if (camelParts.length > 1) {
    return camelParts
      .map((part) => {
        const lk = part.toLowerCase();
        return ENGLISH_WORD_TO_BENGALI_PHONETIC[lk] || transliterateGenericEnglishWordToBengali(part);
      })
      .join(' ');
  }
  return transliterateGenericEnglishWordToBengali(token);
}

function normalizeBengaliLoanwordToken(token: string): string {
  if (NATIVE_BENGALI_SYLLABLE_WHITELIST.has(token)) {
    return token;
  }
  return LOANWORD_PHONETIC_REPAIRS[token] ?? token;
}

export interface BengaliTextNormalizationReport {
  normalizedText: string;
  changesApplied: string[];
}

/**
 * Normalizes Bengali (and mixed Bengali-English) text strictly before passing it
 * to neural TTS models. Safe and idempotent on plain Bengali prose and unseen words.
 */
export function normalizeBengaliForTts(rawText: string): BengaliTextNormalizationReport {
  const changesApplied: string[] = [];
  let text = (rawText || '').normalize('NFC');

  // 1. Repair decomposed Bengali Unicode sequences, legacy Assamese glyphs & invisible chars (keeping র\u200D্য)
  const beforeUnicode = text;
  text = text
    .replace(/\u09F0/g, '\u09B0') // ৰ -> র
    .replace(/\u09F1/g, '\u09AC') // ৱ -> ব
    .replace(/\u09C7\u09BE/g, '\u09CB') // ে + া -> ো
    .replace(/\u09C7\u09D7/g, '\u09CC') // ে + ৗ -> ৌ
    .replace(/\u09A1\u09BC/g, '\u09DC') // ড + ় -> ড়
    .replace(/\u09A2\u09BC/g, '\u09DD') // ঢ + ় -> ঢ়
    .replace(/\u09AF\u09BC/g, '\u09DF') // য + ় -> য়
    .replace(/\u09A4\u09CD\u200D/g, '\u09CE') // ত্‍ -> ৎ
    .replace(/[\u200B\uFEFF]/g, '')
    .replace(/([^\u09B0])\u200D/g, '$1')
    .replace(/\u200C(?!\u09CD)/g, '');
  if (text !== beforeUnicode) {
    changesApplied.push('unicode-nfc-kar-repair');
  }

  // 2. Currencies, temperatures, units, phones, years & numerals
  const beforeNum = text;

  // Currencies: ৳, $, ₹, €, £
  text = text.replace(
    /(?:৳\s*([০-৯0-9,]+(?:\.[০-৯0-9]+)?)|([০-৯0-9,]+(?:\.[০-৯0-9]+)?)\s*৳)(\s*টাকা)?/g,
    (_m, a, b, alreadyTaka) => {
      const words = numericTokenToBengaliWords(a || b);
      return alreadyTaka ? `${words} টাকা` : `${words} টাকা `;
    }
  );
  text = text.replace(
    /\$\s*([০-৯0-9,]+(?:\.[০-৯0-9]+)?)(\s*ডলার)?/g,
    (_m, amt, alreadyDollar) => {
      const words = numericTokenToBengaliWords(amt);
      return alreadyDollar ? `${words} ডলার` : `${words} ডলার `;
    }
  );
  text = text.replace(
    /₹\s*([০-৯0-9,]+(?:\.[০-৯0-9]+)?)(\s*(?:রুপি|টাকা))?/g,
    (_m, amt, alreadyUnit) => {
      const words = numericTokenToBengaliWords(amt);
      return alreadyUnit ? `${words} ${alreadyUnit.trim()}` : `${words} রুপি `;
    }
  );
  text = text.replace(
    /€\s*([০-৯0-9,]+(?:\.[০-৯0-9]+)?)(\s*ইউরো)?/g,
    (_m, amt, alreadyUnit) => {
      const words = numericTokenToBengaliWords(amt);
      return alreadyUnit ? `${words} ইউরো` : `${words} ইউরো `;
    }
  );
  text = text.replace(
    /£\s*([০-৯0-9,]+(?:\.[০-৯0-9]+)?)(\s*পাউন্ড)?/g,
    (_m, amt, alreadyUnit) => {
      const words = numericTokenToBengaliWords(amt);
      return alreadyUnit ? `${words} পাউন্ড` : `${words} পাউন্ড `;
    }
  );

  // Temperature: 25°C / ৩২°F / 180°
  text = text.replace(
    /([০-৯0-9]+(?:\.[০-৯0-9]+)?)\s*°\s*([CF])?/gi,
    (_m, val, scale) => {
      const words = numericTokenToBengaliWords(val);
      if (scale?.toUpperCase() === 'C') return `${words} ডিগ্রি সেলসিয়াস `;
      if (scale?.toUpperCase() === 'F') return `${words} ডিগ্রি ফারেনহাইট `;
      return `${words} ডিগ্রি `;
    }
  );

  // Measurements & digital storage units after numbers
  const unitMap: Record<string, string> = {
    km: 'কিলোমিটার',
    কিমি: 'কিলোমিটার',
    kg: 'কেজি',
    কেজি: 'কেজি',
    mg: 'মিলিগ্রাম',
    gm: 'গ্রাম',
    g: 'গ্রাম',
    ml: 'মিলিলিটার',
    cm: 'সেন্টিমিটার',
    mm: 'মিলিমিটার',
    gb: 'জিবি',
    mb: 'এমবি',
    tb: 'টিবি',
    kb: 'কেবি',
    khz: 'কিলোহার্জ',
    hz: 'হার্জ',
    hr: 'ঘণ্টা',
    hrs: 'ঘণ্টা',
    min: 'মিনিট',
    mins: 'মিনিট',
    sec: 'সেকেন্ড',
    secs: 'সেকেন্ড'
  };
  text = text.replace(
    /([০-৯0-9]+(?:\.[০-৯0-9]+)?)\s*(km|কিমি|kg|কেজি|mg|gm|ml|cm|mm|gb|mb|tb|kb|khz|hz|hrs?|mins?|secs?)(?=$|[\s,।.!?)"'”’])/gi,
    (_m, numTok, unitRaw) => {
      const words = numericTokenToBengaliWords(numTok);
      const unitBn = unitMap[unitRaw.toLowerCase()] || unitRaw;
      return `${words} ${unitBn}`;
    }
  );

  // Phone-style hyphenated digit groups (e.g. 01711-223344 or ০১৭১১-২২৩৩৪৪)
  text = text.replace(
    /(^|[\s(])(\+?০?[০-৯0-9]{3,5})[-]([০-৯0-9]{4,8})(?=$|[\s),।.!?])/g,
    (_m, lead, p1, p2) => {
      const d1 = toAsciiDigits(p1.replace(/^\+/, ''))
        .split('')
        .map((d) => BENGALI_SINGLE_DIGIT_WORDS[d] ?? d)
        .join(' ');
      const d2 = toAsciiDigits(p2)
        .split('')
        .map((d) => BENGALI_SINGLE_DIGIT_WORDS[d] ?? d)
        .join(' ');
      const plusPrefix = p1.startsWith('+') ? 'প্লাস ' : '';
      return `${lead}${plusPrefix}${d1}, ${d2}`;
    }
  );

  // Historical/calendar years (e.g. "১৯৭১ সালে", "1971 সালের", "১৯৫২ খ্রিস্টাব্দে")
  text = text.replace(
    /(^|[\s(])([১২12][০-৯0-9]{3})(?=\s+(?:সাল|সালে|সালের|খ্রিস্টাব্দ|ইং))/g,
    (_m, lead, yr) => `${lead}${yearToBengaliWords(yr)}`
  );

  // Percentage expansion (২৫%, 25.5%)
  text = text.replace(
    /([০-৯0-9]+(?:\.[০-৯0-9]+)?)\s*%/g,
    (_m, val) => `${numericTokenToBengaliWords(val)} শতাংশ `
  );

  // Ordinals (১ম..১০ম, 1st..3rd)
  text = text.replace(
    /(^|[\s(])(১ম|২[য়য়]|৩[য়য়]|৪র্থ|৫ম|৬ষ্ঠ|৭ম|৮ম|৯ম|১০ম|1st|2nd|3rd)(?=$|[\s),।.!?])/gi,
    (_m, lead, ord) => `${lead}${BENGALI_ORDINALS[ord.toLowerCase()] || BENGALI_ORDINALS[ord] || ord}`
  );

  // Clock times (১২:৩০ -> বারোটা ত্রিশ, 10:05 -> দশটা পাঁচ)
  text = text.replace(
    /(^|[^0-9০-৯A-Za-z:])([০-৯0-9]{1,2}):([০-৯0-9]{2})(?=$|[^0-9০-৯A-Za-z:])/g,
    (_m, lead, hh, mm) => {
      const mVal = parseInt(toAsciiDigits(mm), 10);
      const hWords = numericTokenToBengaliWords(hh);
      return mVal === 0 ? `${lead}${hWords}টা` : `${lead}${hWords}টা ${integerToBengaliWords(mVal)}`;
    }
  );

  // Semantic version tags (e.g. v3.3.0, V2.1) -> ভার্সন তিন দশমিক তিন দশমিক শূন্য
  text = text.replace(
    /\b[vV]([০-৯0-9]+(?:\.[০-৯0-9]+)+)\b/g,
    (_m, verNums) => {
      const expanded = String(verNums)
        .split('.')
        .map((p) => numericTokenToBengaliWords(p))
        .join(' দশমিক ');
      return `ভার্সন ${expanded}`;
    }
  );

  // Plain numbers (Bengali & ASCII numerals, decimals, comma-grouped numbers)
  text = text.replace(
    /(^|[^0-9০-৯A-Za-z.])([০-৯0-9]{1,3}(?:,[০-৯0-9]{2,3})+|[০-৯0-9]+(?:\.[০-৯0-9]+)?)(?=$|[^0-9০-৯A-Za-z])/g,
    (_m, lead, numTok) => `${lead}${numericTokenToBengaliWords(numTok)}`
  );
  if (text !== beforeNum) {
    changesApplied.push('bengali-numeral-currency-unit-expansion');
  }

  // 3. Inline mixed Bengali-English Latin word & acronym phonetic transliteration
  const beforeLatin = text;
  text = text.replace(/\b([A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*(?:[-_][A-Za-z0-9]+)*)\b/g, (latinTok) =>
    transliterateEnglishTokenToBengali(latinTok)
  );
  if (text !== beforeLatin) {
    text = text
      .replace(/\u09A1\u09BC/g, '\u09DC')
      .replace(/\u09A2\u09BC/g, '\u09DD')
      .replace(/\u09AF\u09BC/g, '\u09DF');
    changesApplied.push('mixed-english-phonetic-transliteration');
  }

  // 4. Clean up any pre-existing `-স` hyphenation or trailing virama loanword distortions
  const beforeLoanwords = text;
  text = text.replace(/[\u0980-\u09FF]+(?:-[\u0980-\u09FF]+)?/g, (bnTok) =>
    normalizeBengaliLoanwordToken(bnTok)
  );
  if (text !== beforeLoanwords) {
    changesApplied.push('loanword-orthography-repair');
  }

  // 5. Natural punctuation, final nukta consistency & breath-pause cadence hygiene
  const beforePunct = text;
  text = text
    .replace(/\u09A1\u09BC/g, '\u09DC')
    .replace(/\u09A2\u09BC/g, '\u09DD')
    .replace(/\u09AF\u09BC/g, '\u09DF')
    // ASCII period immediately after Bengali character -> Bengali danda (।) for native sentence cadence
    .replace(/([\u0980-\u09FF])\.(?=\s|$|["'”’)])/g, '$1।')
    // Explanatory colon/semicolon inside Bengali clauses -> soft breath comma
    .replace(/([\u0980-\u09FF])\s*[:;]\s*(?=[\u0980-\u09FF])/g, '$1, ')
    // Collapse double punctuation
    .replace(/।{2,}/g, '।')
    .replace(/\.{4,}/g, '...')
    // Convert em/en dashes to crisp comma pauses when flanked by Bengali words
    .replace(/([\u0980-\u09FF])\s*[—–]+\s*([\u0980-\u09FF])/g, '$1, $2')
    .replace(/\s+([,।!?])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (text !== beforePunct) {
    changesApplied.push('punctuation-cadence-normalization');
  }

  return {
    normalizedText: text,
    changesApplied
  };
}
