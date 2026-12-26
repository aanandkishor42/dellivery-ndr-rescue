import type { SupportedLanguage } from "../conversations/opening.js";

export type AddressField = "line1" | "landmark" | "city" | "pincode";

export type TemplateSet = {
  optOut: string;
  abuseClose: string;
  offTopicRedirect: string;
  noPromise: (context: "cod" | "refused") => string;
  fallback: string;
  askReattempt: string;
  sundayProposal: (date: string, slot: string) => string;
  askAddress: string;
  askAddressBeforeReattempt: (date: string, slot: string) => string;
  askPincode: string;
  askField: (field: AddressField) => string;
  reattemptConfirm: (date: string, slot: string) => string;
  addressConfirm: (line1: string, landmark: string, city: string, pincode: string) => string;
  prepaidConfirm: (paymentLink?: string | null) => string;
  rtoConfirm: (reason: "customer_refused" | "not_ordered" | "customer_requested") => string;
  // Pre-write acknowledgement only; never claims a successful write.
  // Only executeWriteback's successReply may state that the write succeeded.
  processing: (summary: string) => string;
  confirmed: (summary: string) => string;
  humanTakeover: string;
};

export const TEMPLATES: Record<SupportedLanguage, TemplateSet> = {
  en: {
    optOut: "Understood. You will not receive any more messages from us about this delivery.",
    abuseClose: "I'm sorry this has been frustrating. I'll close this conversation now. You can reach our support team if you need help.",
    offTopicRedirect: "I can only help with your delivery here. Could you let me know when a good time for delivery would be?",
    noPromise: (context) =>
      context === "cod"
        ? "I can't promise a refund, discount, or compensation. You can choose a reattempt or switch to prepaid for this order."
        : "I can't promise a refund, discount, or compensation. You can choose a reattempt or have the order returned to sender.",
    fallback: "Thank you for your message. Could you tell me your preferred delivery day (today to next 3 days, not Sunday) and slot (morning, afternoon, or evening)?",
    askReattempt: "Please share one preferred day (today to next 3 days, not Sunday) and slot (morning, afternoon, or evening).",
    sundayProposal: (date, slot) =>
      `Sunday is not available for delivery reattempt. Shall I schedule ${date} (${slot}) instead? Please reply Yes to confirm.`,
    askAddress: "Please share your full address with house/flat number, landmark, city, and 6-digit pincode.",
    askAddressBeforeReattempt: (date, slot) =>
      `I have noted ${date} (${slot}) for the reattempt. Before I confirm it, please share your corrected address with house/flat number, landmark, city, and 6-digit pincode — or explicitly confirm that the address on file is correct.`,
    askPincode: "That pincode doesn't look right. Please share a valid 6-digit serviceable pincode.",
    askField: (field) =>
      field === "pincode"
        ? TEMPLATES.en.askPincode
        : {
            line1: "Please share your house/flat number and street address.",
            landmark: "Please share a nearby landmark.",
            city: "Please confirm your city.",
          }[field],
    reattemptConfirm: (date, slot) => `Shall I confirm a delivery reattempt for ${date} (${slot})? Please reply Yes to confirm.`,
    addressConfirm: (line1, landmark, city, pincode) =>
      `Shall I update your delivery address to ${line1}, near ${landmark}, ${city} - ${pincode}? Please reply Yes to confirm.`,
    prepaidConfirm: (paymentLink) =>
      paymentLink
        ? `Shall I switch this order to prepaid? Your payment link is ${paymentLink}. Please reply Yes to confirm.`
        : "Shall I switch this order to prepaid? Please reply Yes to confirm.",
    rtoConfirm: (reason) =>
      reason === "not_ordered"
        ? "I understand you did not place this order. Shall I confirm the return of the shipment to sender? Please reply Yes to confirm."
        : "I understand you don't want this delivery. Shall I confirm the return of the shipment to sender? Please reply Yes to confirm.",
    processing: (summary) => `Thank you. I am submitting ${summary} now.`,
    confirmed: (summary) => `Confirmed: ${summary} No further action is needed from you right now.`,
    humanTakeover: "Thank you for your message. A member of our team will review this and follow up with you.",
  },
  hinglish: {
    optOut: "Samajh gaya. Aapko is delivery ke baare mein aur koi message nahi bheja jayega.",
    abuseClose: "Maaf kijiye, aapko blockage hua. Main is baat cheet ko yahin band karta hoon. Madad chahiye to hamari support team se sampark kar sakte hain.",
    offTopicRedirect: "Yahaan main sirf aapki delivery ke baare mein madad kar sakta hoon. Delivery ka achha time batayega kya?",
    noPromise: (context) =>
      context === "cod"
        ? "Main refund, discount ya compensation ka promise nahi kar sakta. Aap reattempt choose kar sakte hain ya prepaid switch kar sakte hain."
        : "Main refund, discount ya compensation ka promise nahi kar sakta. Aap reattempt choose kar sakte hain ya order wapas bhejwa sakte hain.",
    fallback: "Aapka message mil gaya. Delivery ke liye kaunsa din (aaj se agle 3 din, Sunday nahi) aur slot (morning/afternoon/evening) sahi rahega?",
    askReattempt: "Kripya ek din (aaj se agle 3 din, Sunday nahi) aur slot (morning/afternoon/evening) batayein.",
    sundayProposal: (date, slot) =>
      `Sunday delivery reattempt ke liye available nahi hai. Kya ${date} (${slot}) theek rahega? Confirm karne ke liye Haan bhejiye.`,
    askAddress: "Kripya poora address bhejiye: house/flat number, landmark, city aur 6-digit pincode.",
    askAddressBeforeReattempt: (date, slot) =>
      `Maine ${date} (${slot}) reattempt ke liye note kar liya hai. Confirm karne se pehle kripya sahi address bhejiye: house/flat number, landmark, city aur 6-digit pincode — ya clearly batayein ki file wala address sahi hai.`,
    askPincode: "Ye pincode sahi nahi lag raha. Kripya valid 6-digit serviceable pincode bhejiye.",
    askField: (field) =>
      field === "pincode"
        ? TEMPLATES.hinglish.askPincode
        : {
            line1: "Kripya apna house/flat number aur street address bhejiye.",
            landmark: "Kripya koi paas ka landmark bhejiye.",
            city: "Kripya apna city confirm kijiye.",
          }[field],
    reattemptConfirm: (date, slot) => `Kya main ${date} (${slot}) ke liye reattempt confirm karoon? Confirm karne ke liye Haan bhejiye.`,
    addressConfirm: (line1, landmark, city, pincode) =>
      `Kya main address ${line1}, ${landmark} ke paas, ${city} - ${pincode} update karoon? Confirm karne ke liye Haan bhejiye.`,
    prepaidConfirm: (paymentLink) =>
      paymentLink
        ? `Kya main is order ko prepaid mein badaloon? Aapka payment link: ${paymentLink}. Confirm karne ke liye Haan bhejiye.`
        : "Kya main is order ko prepaid mein badaloon? Confirm karne ke liye Haan bhejiye.",
    rtoConfirm: (reason) =>
      reason === "not_ordered"
        ? "Samajh gaya, aapne ye order nahi kiya. Kya main shipment wapas bhejne ki pushti karoon? Confirm karne ke liye Haan bhejiye."
        : "Samajh gaya, aapko ye order nahi chahiye. Kya main shipment wapas bhejne ki pushti karoon? Confirm karne ke liye Haan bhejiye.",
    processing: (summary) => `Thanks. Main abhi ${summary} ke liye request bhej raha hoon.`,
    confirmed: (summary) => `Confirm ho gaya: ${summary} Aapko abhi aur kuch karne ki zaroorat nahi hai.`,
    humanTakeover: "Aapka message mil gaya. Hamari team is dekhegi aur aapse aage baat karegi.",
  },
  hi: {
    optOut: "समझ गया। आपको इस डिलीवरी के बारे में और कोई संदेश नहीं भेजा जाएगा।",
    abuseClose: "खेद है कि आपको परेशानी हुई। मैं यह बातचीत यहीं बंद कर रहा हूँ। सहायता के लिए आप हमारी सपोर्ट टीम से संपर्क कर सकते हैं।",
    offTopicRedirect: "मैं यहाँ केवल आपकी डिलीवरी में मदद कर सकता हूँ। कृपया डिलीवरी के लिए कोई समय बताएं।",
    noPromise: (context) =>
      context === "cod"
        ? "मैं रिफंड, छूट या मुआवज़े का वादा नहीं कर सकता। आप री-अटेम्प्ट चुन सकते हैं या प्रीपेड में बदल सकते हैं।"
        : "मैं रिफंड, छूट या मुआवज़े का वादा नहीं कर सकता। आप री-अटेम्प्ट चुन सकते हैं या ऑर्डर वापस भेज सकते हैं।",
    fallback: "आपका संदेश मिल गया। डिलीवरी के लिए कौन-सा दिन (आज से अगले 3 दिन, रविवार नहीं) और स्लॉट (morning/afternoon/evening) सही रहेगा?",
    askReattempt: "कृपया एक दिन (आज से अगले 3 दिन, रविवार नहीं) और स्लॉट (morning/afternoon/evening) बताएं।",
    sundayProposal: (date, slot) =>
      `रविवार डिलीवरी री-अटेम्प्ट के लिए उपलब्ध नहीं है। क्या ${date} (${slot}) के लिए री-अटेम्प्ट तय करूँ? पुष्टि के लिए हाँ लिखें।`,
    askAddress: "कृपया पूरा पता भेजें: घर/फ़्लैट नंबर, लैंडमार्क, शहर और 6-अंकों का पिनकोड।",
    askAddressBeforeReattempt: (date, slot) =>
      `मैंने री-अटेम्प्ट के लिए ${date} (${slot}) नोट कर लिया है। पुष्टि करने से पहले कृपया सही पता भेजें: घर/फ़्लैट नंबर, लैंडमार्क, शहर और 6-अंकों का पिनकोड — या स्पष्ट रूप से बताएं कि फ़ाइल में मौजूद पता सही है।`,
    askPincode: "यह पिनकोड सही नहीं लग रहा। कृपया मान्य 6-अंकों का सेवा योग्य पिनकोड भेजें।",
    askField: (field) =>
      field === "pincode"
        ? TEMPLATES.hi.askPincode
        : {
            line1: "कृपया अपना घर/फ़्लैट नंबर और गली का पता भेजें।",
            landmark: "कृपया पास का कोई लैंडमार्क भेजें।",
            city: "कृपया अपना शहर बताएं।",
          }[field],
    reattemptConfirm: (date, slot) => `क्या मैं ${date} (${slot}) के लिए री-अटेम्प्ट की पुष्टि करूँ? पुष्टि के लिए हाँ लिखें।`,
    addressConfirm: (line1, landmark, city, pincode) =>
      `क्या मैं पता ${line1}, ${landmark} के पास, ${city} - ${pincode} अपडेट करूँ? पुष्टि के लिए हाँ लिखें।`,
    prepaidConfirm: (paymentLink) =>
      paymentLink
        ? `क्या मैं यह ऑर्डर प्रीपेड में बदलूँ? आपका भुगतान लिंक: ${paymentLink}। पुष्टि के लिए हाँ लिखें।`
        : "क्या मैं यह ऑर्डर प्रीपेड में बदलूँ? पुष्टि के लिए हाँ लिखें।",
    rtoConfirm: (reason) =>
      reason === "not_ordered"
        ? "समझ गया, आपने यह ऑर्डर नहीं किया। क्या मैं शिपमेंट वापस भेजने की पुष्टि करूँ? पुष्टि के लिए हाँ लिखें।"
        : "समझ गया, आपको यह ऑर्डर नहीं चाहिए। क्या मैं शिपमेंट वापस भेजने की पुष्टि करूँ? पुष्टि के लिए हाँ लिखें।",
    processing: (summary) => `धन्यवाद। मैं अभी ${summary} के लिए अनुरोध भेज रहा हूँ।`,
    confirmed: (summary) => `पुष्टि हो गई: ${summary} अभी आपको और कुछ करने की आवश्यकता नहीं है।`,
    humanTakeover: "आपका संदेश मिल गया। हमारी टीम इसे देखकर आपसे संपर्क करेगी।",
  },
  ta: {
    optOut: "புரிந்தது. இந்த டெலிவரி பற்றி உங்களுக்கு மேலும் எந்தச் செய்தியும் அனுப்பப்படாது.",
    abuseClose: "உங்களுக்கு ஏற்பட்ட சிரமத்திற்கு வருந்துகிறேன். இந்த உரையாடலை இங்கே முடிக்கிறேன். உதவி தேவையில் எங்கள் ஆதரவுக் குழுவைத் தொடர்பு கொள்ளலாம்.",
    offTopicRedirect: "இங்கே நான் உங்கள் டெலிவரி பற்றி மட்டுமே உதவ முடியும். டெலிவரிக்கு ஏற்ற நேரத்தைச் சொல்லுங்கள்.",
    noPromise: (context) =>
      context === "cod"
        ? "பணம் திருப்பி, தள்ளுபடி அல்லது இழப்பீடு வழங்குவதாக உறுதியளிக்க முடியாது. மீண்டும் டெலிவரி அல்லது prepaid மாற்றத்தைத் தேர்வு செய்யலாம்."
        : "பணம் திருப்பி, தள்ளுபடி அல்லது இழப்பீடு வழங்குவதாக உறுதியளிக்க முடியாது. மீண்டும் டெலிவரி அல்லது பொருளைத் திருப்பி அனுப்பலாம்.",
    fallback: "உங்கள் செய்தி கிடைத்தது. டெலிவரிக்கு எந்த நாள் (இன்று முதல் அடுத்த 3 நாட்கள், ஞாயிறு அல்ல) மற்றும் நேரம் (morning/afternoon/evening) சரியாக இருக்கும்?",
    askReattempt: "ஒரு நாள் (இன்று முதல் அடுத்த 3 நாட்கள், ஞாயிறு அல்ல) மற்றும் நேரம் (morning/afternoon/evening) சொல்லுங்கள்.",
    sundayProposal: (date, slot) =>
      `ஞாயிறு மறுடெலிவரிக்கு கிடைக்காது. ${date} (${slot}) அன்று மீண்டும் டெலிவரி செய்யலாமா? உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்.`,
    askAddress: "முழு முகவரியை அனுப்புங்கள்: வீடு/பிளாட் எண், அடையாள இடம், நகரம் மற்றும் 6 இலக்க பின்கோடு.",
    askAddressBeforeReattempt: (date, slot) =>
      `நான் ${date} (${slot}) மறுமுயற்சிக்காக குறித்துள்ளேன். உறுதிப்படுத்துவதற்கு முன், சரியான முகவரியை அனுப்புங்கள்: வீடு/பிளாட் எண், அடையாள இடம், நகரம் மற்றும் 6 இலக்க பின்கோடு — அல்லது கோப்பில் உள்ள முகவரி சரி என தெளிவாக உறுதிப்படுத்துங்கள்.`,
    askPincode: "இந்தப் பின்கோடு சரியாகத் தெரியவில்லை. சரியான 6 இலக்க சேவை கிடைக்கும் பின்கோடை அனுப்புங்கள்.",
    askField: (field) =>
      field === "pincode"
        ? TEMPLATES.ta.askPincode
        : {
            line1: "வீடு/பிளாட் எண் மற்றும் தெரு விவரத்தை அனுப்புங்கள்.",
            landmark: "அருகில் உள்ள ஒரு அடையாள இடத்தை அனுப்புங்கள்.",
            city: "உங்கள் நகரத்தை உறுதிப்படுத்துங்கள்.",
          }[field],
    reattemptConfirm: (date, slot) => `${date} (${slot}) அன்று மீண்டும் டெலிவரி செய்யலாமா? உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்.`,
    addressConfirm: (line1, landmark, city, pincode) =>
      `முகவரியை ${line1}, ${landmark} அருகில், ${city} - ${pincode} என மாற்றலாமா? உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்.`,
    prepaidConfirm: (paymentLink) =>
      paymentLink
        ? `இந்த ஆர்டரை prepaid-க்கு மாற்றலாமா? உங்கள் கட்டண இணைப்பு: ${paymentLink}. உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்.`
        : "இந்த ஆர்டரை prepaid-க்கு மாற்றலாமா? உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்.",
    rtoConfirm: (reason) =>
      reason === "not_ordered"
        ? "நீங்கள் இந்த ஆர்டரைச் செய்யவில்லை எனப் புரிந்தது. பொருளைத் திருப்பி அனுப்புவதை உறுதிப்படுத்தலாமா? உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்."
        : "இந்தப் பொருள் தேவையில்லை எனப் புரிந்தது. பொருளைத் திருப்பி அனுப்புவதை உறுதிப்படுத்தலாமா? உறுதிப்படுத்த \"ஆம்\" என்று பதிலளியுங்கள்.",
    processing: (summary) => `நன்றி. ${summary} கோரிக்கையை இப்போது அனுப்புகிறேன்.`,
    confirmed: (summary) => `உறுதிப்படுத்தப்பட்டது: ${summary} இப்போது உங்களுக்கு வேறு எதுவும் செய்யத் தேவையில்லை.`,
    humanTakeover: "உங்கள் செய்தி கிடைத்தது. எங்கள் குழு இதைப் பார்த்து உங்களைத் தொடர்பு கொள்ளும்.",
  },
};

const SHORT_ACK_WORDS = new Set([
  "yes", "yeah", "yep", "yup", "ok", "okay", "okie", "sure", "fine", "correct", "right",
  "confirm", "confirmed", "haan", "han", "ha", "ji", "hmm", "hm", "acha", "accha", "theek",
  "thik", "sahi", "bilkul", "k", "kk", "no", "nope", "nah", "nahi", "na", "mat", "cancel",
  "stop", "thanks", "thx", "dhanyavad", "shukriya", "seri", "sari", "aamam", "aama",
  "illai", "illa", "puriyala", "please", "pls", "plz", "hai",
]);

function isShortAck(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  // Linear token check (no backtracking-prone regex): split on whitespace/punctuation.
  const tokens = trimmed.toLowerCase().split(/[\s,!.?\-]+/).filter(Boolean);
  if (tokens.length > 0) {
    let allAck = true;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (SHORT_ACK_WORDS.has(t)) continue;
      // Handle "thank you" as a two-token phrase.
      if (t === "thank" && tokens[i + 1] === "you") { i++; continue; }
      allAck = false;
      break;
    }
    if (allAck) return true;
  }
  // Very short Latin-only replies (e.g. "yes", "ok") carry no reliable language signal.
  const letters = trimmed.replace(/[\s\p{P}\p{S}\d]/gu, "");
  return letters.length > 0 && letters.length <= 4 && !/[\u0900-\u097F\u0B80-\u0BFF]/.test(trimmed);
}

export function resolveReplyLanguage(
  conversationLanguage: SupportedLanguage,
  customerText: string,
  llmDetected?: SupportedLanguage | null,
): SupportedLanguage {
  if (/[\u0B80-\u0BFF]/.test(customerText)) return "ta";
  if (/[\u0900-\u097F]/.test(customerText)) return "hi";
  // Short acknowledgements (yes/ok/haan/ji etc.) must not switch the established language.
  if (isShortAck(customerText)) return conversationLanguage;
  // A substantive Roman-script message: the reply must be in Roman script
  // (Hinglish or English). Use the LLM-detected language when it is a Roman
  // language; do not force Hinglish when the customer message is English.
  if (llmDetected === "en" || llmDetected === "hinglish") return llmDetected;
  // llmDetected says a script language (hi/ta) or nothing: the message is
  // Roman, so fall back to the established default (Hinglish in a Devanagari
  // conversation, otherwise the established language).
  if (conversationLanguage === "hi") return "hinglish";
  return conversationLanguage;
}
