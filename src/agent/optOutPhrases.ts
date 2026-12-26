// Which messages mean "stop messaging me", in English, Hinglish, Hindi and Tamil.
//
// Two kinds of phrase:
//  - explicit ones ("STOP", "unsubscribe", "message mat karo") always opt out;
//  - generic verbs ("mat bhejo", "band karo", "அனுப்ப வேண்டாம்") also appear in delivery
//    talk ("kal mat bhejo, parso bhejo"), so they only count when the message
//    does not mention a day, an order or something else being closed.

const MESSAGE = "(?:messages?|msgs?|texts?|sms|whatsapp|मैसेज|मेसेज|मैसेजेस|संदेश|एसएमएस|மெசேஜ்?|மெசேஜை|செய்தி(?:கள்|களை|யை)?)";
const MESSAGE_RE = new RegExp(MESSAGE, "iu");

// "bus stop" is a landmark and "non-stop" an adjective, not a request.
const LANDMARK_RE = /\b(?:bus|metro|auto|tram|cab|taxi|school|one|non)[\s-]*stop\b|बस\s*स्टॉप|(?:பஸ்|பேருந்து)\s*ஸ்டாப்/giu;
const PINCODE_RE = /(?<!\d)[1-9]\d{5}(?!\d)/;
const KEEP_GOING_RE = /\b(?:don'?t|do not|not|never)\s+stop\b|\bstop\s+(?:mat|na)\b|\bband\s+(?:mat|na)\s+kar|\bband\s+kar\w*\s+mat\b/iu;

const EXPLICIT: RegExp[] = [
  /\bunsubscribe\b|\bopt(?:ing)?[\s-]?out\b|\bno more (?:messages?|msgs?|texts?|calls?)\b/iu,
  /\b(?:don'?t|do not|never)\s+(?:ever\s+)?(?:message|msg|text|contact|whatsapp)\s+(?:me|us|again|any\s?more)\b/iu,
  /\bdo not (?:message|text|contact|call)\b(?!\s*,)/iu,
  /\b(?:don'?t|do not)\s+send\s+(?:me\s+)?(?:any\s+)?(?:more\s+)?(?:messages?|msgs?|texts?)\b/iu,
  /\b(?:remove|delete)\s+my\s+number\b|\bleave me alone\b/iu,
  // Hinglish: "message band karo", "mujhe msg mat bhejna", "contact mat karo"
  /\b(?:messages?|msgs?|sms|whatsapp)\s+(?:(?:karna|bhejna|ko|bhi)\s+)?band\b|\bbhejna\s+band\b/iu,
  /\b(?:messages?|msgs?|sms|whatsapp|contact)\s+(?:(?:bhi|kabhi|aur|dobara)\s+)?(?:mat|na)\s+(?:kar|bhej|do\b)/iu,
  /\b(?:messages?|msgs?|sms)\s+(?:nahi|nahin|nai)\s+chahiye/iu,
  // Hindi
  new RegExp(`${MESSAGE}\\s+(?:नहीं|नही)\\s+चाहिए`, "iu"),
  new RegExp(`${MESSAGE}\\s+(?:(?:करना|भेजना)\\s+)?(?:बंद|रोक)`, "iu"),
  new RegExp(`(?:${MESSAGE}|संपर्क|सम्पर्क)\\s+(?:(?:भी|कभी|और|दोबारा)\\s+)?(?:मत|न|ना)\\s+(?:कर|भेज)`, "iu"),
  // Tamil
  new RegExp(`${MESSAGE}\\s+(?:(?:இனி|எதுவும்)\\s+)?(?:வேண்டாம்|அனுப்பா|அனுப்ப\\s+வேண்டாம்|நிறுத்)`, "iu"),
  /தொடர்பு\s*(?:கொள்ள\s*வேண்டாம்|கொள்ளாதீ)|இனி\s+அனுப்பாதீ/u,
  /\b(?:messages?|msgs?)\s+(?:anuppa\s*(?:vendam|dh?ee?n?ga|dh?e)|venda?m|venam)/iu,
];

const GENERIC: RegExp[] = [
  /\bband\s+kar(?:o|do|\s+do|iye|\s+dijiye|en)\b|\bmat\s+bhej/iu,
  /(?:^|\s)(?:बंद|रोक)\s*(?:करो|कर\s+दो|करें|कीजिए|कर\s+दीजिए|दो|दीजिए)|(?:मत|न)\s+भेज/u,
  /(?:^|\s)(?:रुको|रुकिए|स्टॉप)(?=$|[\s.!।])/u,
  /நிறுத்து|அனுப்ப\s*வேண்டாம்|அனுப்பாதீ|ஸ்டாப்/u,
  /\banuppa\s*vendam\b|\bniruthu/iu,
];
// Words that make a generic verb about the delivery, or about something else being closed.
const DELIVERY_CONTEXT_RE = new RegExp(
  [
    "\\b(?:order|parcel|package|delivery|courier|saa?maan|product|aaj|kal|parso|abhi|subah|dopahar|shaam|today|tomorrow|(?:mon|tues|wednes|thurs|fri|satur|sun)day|somvaa?r|mangalvaa?r|budhvaa?r|guruvaa?r|shukravaa?r|shanivaa?r|ravivaa?r|phone|mobile|office|gate|shop|dukaan|dukan|ghar)\\b",
    "ऑर्डर|आर्डर|पार्सल|पैकेट|डिलीवरी|डिलिवरी|कूरियर|सामान|आज|कल|परसों|अभी|सुबह|दोपहर|शाम|वार(?=$|\\s)|संडे|मंडे|फ़ोन|फोन|मोबाइल|ऑफिस|ऑफ़िस|गेट|दुकान|घर",
    "ஆர்டர்|பார்சல்|டெலிவரி|பொருள்|இன்று|இன்னைக்கு|நாளை|நாளைக்கு|காலை|மதியம்|மாலை|கிழமை|போன்",
  ].join("|"),
  "iu",
);

export function matchesOptOut(input: string): boolean {
  const text = input.normalize("NFC").replace(/[’‘`]/g, "'").replace(LANDMARK_RE, " ");
  if (KEEP_GOING_RE.test(text)) return false;
  if (EXPLICIT.some((re) => re.test(text))) return true;
  // A message with a pincode is an address ("... near Gandhi stop, 411001").
  if (PINCODE_RE.test(text) && !MESSAGE_RE.test(text)) return false;
  if (/(?<!\w)stop(?!\w)(?!\s+(?:wasting|bothering|calling|giving|by|at|near|(?:the\s+|my\s+|this\s+)?(?:delivery|order|parcel)(?!\s+messages?)))/iu.test(text)) return true;
  return GENERIC.some((re) => re.test(text)) && !DELIVERY_CONTEXT_RE.test(text);
}
