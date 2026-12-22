import type { TmsReasonCode } from "../tms/config.js";

export type SupportedLanguage = "en" | "hi" | "hinglish" | "ta";

export function normalizeLanguage(value: string | null | undefined): SupportedLanguage {
  const v = (value ?? "").toLowerCase().trim();
  if (v === "hi" || v === "hindi") return "hi";
  if (v === "ta" || v === "tamil") return "ta";
  if (v === "hinglish") return "hinglish";
  return "en";
}

type TemplateKey = TmsReasonCode;

const TEMPLATES: Record<SupportedLanguage, Record<TemplateKey, string>> = {
  en: {
    CUSTOMER_NOT_REACHABLE:
      "Hi {name}, this is Dellivery about your COD order ({awb}). We could not reach you during delivery. When would be a good time for reattempt? Please reply with a day (today to next 3 days) and slot (morning/afternoon/evening).",
    ADDRESS_ISSUE:
      "Hi {name}, this is Dellivery about your COD order ({awb}). The delivery could not be completed due to an address issue. Please share your full address with house/flat number, landmark, and 6-digit pincode.",
    FUTURE_DELIVERY_REQUESTED:
      "Hi {name}, this is Dellivery about your COD order ({awb}). You asked for delivery at another time. Please tell us the preferred day (today to next 3 days) and slot (morning/afternoon/evening).",
    CUSTOMER_REFUSED:
      "Hi {name}, this is Dellivery about your COD order ({awb}). The delivery was marked as refused. If you still want the order, we can help with a reattempt. If you do not want it, please reply clearly and we can close it.",
    COD_NOT_READY:
      "Hi {name}, this is Dellivery about your COD order ({awb}). COD payment was not ready at delivery time. You can choose a reattempt (day + morning/afternoon/evening slot) or switch to prepaid. Reply with your choice.",
  },
  hinglish: {
    CUSTOMER_NOT_REACHABLE:
      "Hi {name}, Dellivery se bol rahe hain. Aapke COD order ({awb}) ki delivery ke time aapse contact nahi ho paya. Reattempt ke liye kaunsa din (aaj se agle 3 din) aur slot (morning/afternoon/evening) theek rahega?",
    ADDRESS_ISSUE:
      "Hi {name}, Dellivery se bol rahe hain. Aapke COD order ({awb}) ka address issue ki wajah se deliver nahi ho paya. Please apna full address house/flat number, landmark aur 6-digit pincode ke saath bhejiye.",
    FUTURE_DELIVERY_REQUESTED:
      "Hi {name}, Dellivery se bol rahe hain. Aapne {awb} order ke liye dusre time delivery maangi thi. Please bataye kaunsa din (aaj se agle 3 din) aur slot (morning/afternoon/evening) aapko sahi rahega.",
    CUSTOMER_REFUSED:
      "Hi {name}, Dellivery se bol rahe hain. Aapka COD order ({awb}) refused mark hua tha. Agar aapko order chahiye to hum reattempt arrange kar sakte hain. Agar nahi chahiye, to please clearly bata dijiye.",
    COD_NOT_READY:
      "Hi {name}, Dellivery se bol rahe hain. Aapke COD order ({awb}) ke delivery time par COD payment ready nahi tha. Aap reattempt choose kar sakte hain (din + morning/afternoon/evening slot) ya prepaid switch kar sakte hain. Please apna choice bataye.",
  },
  hi: {
    CUSTOMER_NOT_REACHABLE:
      "नमस्ते {name}, यह Dellivery से है। आपके COD ऑर्डर ({awb}) की डिलीवरी के समय आपसे संपर्क नहीं हो पाया। कृपया री-अटेम्प्ट के लिए दिन (आज से अगले 3 दिन) और स्लॉट (morning/afternoon/evening) बताएं।",
    ADDRESS_ISSUE:
      "नमस्ते {name}, यह Dellivery से है। आपके COD ऑर्डर ({awb}) का पता सही न होने के कारण डिलीवरी नहीं हो पाई। कृपया घर/फ्लैट नंबर, लैंडमार्क और 6-अंकों का पिनकोड सहित पूरा पता भेजें।",
    FUTURE_DELIVERY_REQUESTED:
      "नमस्ते {name}, यह Dellivery से है। आपने {awb} ऑर्डर के लिए अलग समय पर डिलीवरी मांगी थी। कृपया अपना पसंदीदा दिन (आज से अगले 3 दिन) और स्लॉट (morning/afternoon/evening) बताएं।",
    CUSTOMER_REFUSED:
      "नमस्ते {name}, यह Dellivery से है। आपका COD ऑर्डर ({awb}) डिलीवरी पर अस्वीकार किया गया था। अगर आप ऑर्डर लेना चाहते हैं तो हम री-अटेम्प्ट करा सकते हैं। अगर नहीं चाहिए, तो कृपया साफ़ तौर पर बता दें।",
    COD_NOT_READY:
      "नमस्ते {name}, यह Dellivery से है। आपके COD ऑर्डर ({awb}) की डिलीवरी के समय नकद भुगतान तैयार नहीं था। आप री-अटेम्प्ट (दिन + morning/afternoon/evening स्लॉट) चुन सकते हैं या प्रीपेड में बदल सकते हैं। कृपया अपना विकल्प बताएं।",
  },
  ta: {
    CUSTOMER_NOT_REACHABLE:
      "வணக்கம் {name}, இது Dellivery. உங்கள் COD ஆர்டர் ({awb}) டெலிவரி போது உங்களை தொடர்பு கொள்ள முடியவில்லை. மீண்டும் டெலிவரி செய்ய எந்த நாள் (இன்று முதல் அடுத்த 3 நாட்கள்) மற்றும் எந்த நேரம் (morning/afternoon/evening) சரியாக இருக்கும் என்று சொல்லுங்கள்.",
    ADDRESS_ISSUE:
      "வணக்கம் {name}, இது Dellivery. உங்கள் COD ஆர்டர் ({awb}) முகவரி பிரச்சனையால் டெலிவரி செய்ய முடியவில்லை. வீடு/பிளாட் எண், அடையாள இடம் (landmark), 6 இலக்க பின்கோடு ஆகியவற்றுடன் முழு முகவரியை அனுப்புங்கள்.",
    FUTURE_DELIVERY_REQUESTED:
      "வணக்கம் {name}, இது Dellivery. உங்கள் {awb} ஆர்டரை வேறு நேரத்தில் டெலிவரி செய்ய கேட்டிருந்தீர்கள். தயவுசெய்து உங்களுக்கு சரியான நாள் (இன்று முதல் அடுத்த 3 நாட்கள்) மற்றும் நேரம் (morning/afternoon/evening) சொல்லுங்கள்.",
    CUSTOMER_REFUSED:
      "வணக்கம் {name}, இது Dellivery. உங்கள் COD ஆர்டர் ({awb}) டெலிவரியில் மறுக்கப்பட்டதாக குறிக்கப்பட்டது. நீங்கள் இன்னும் ஆர்டர் வேண்டுமெனில் மீண்டும் டெலிவரி ஏற்பாடு செய்யலாம். வேண்டாம் என்றால் தெளிவாக சொல்லுங்கள்.",
    COD_NOT_READY:
      "வணக்கம் {name}, இது Dellivery. உங்கள் COD ஆர்டர் ({awb}) டெலிவரி நேரத்தில் பணம் தயாராக இல்லை. நீங்கள் மீண்டும் டெலிவரி (நாள் + morning/afternoon/evening நேரம்) தேர்வு செய்யலாம் அல்லது prepaid-க்கு மாற்றலாம். உங்கள் தேர்வை சொல்லுங்கள்.",
  },
};

function safeName(name: string | undefined): string {
  const n = (name ?? "").trim();
  return n || "customer";
}

export function getOpeningMessage(args: {
  reasonCode: string;
  preferredLanguage?: string | null;
  customerName?: string;
  awb: string;
}): { language: SupportedLanguage; text: string } {
  const language = normalizeLanguage(args.preferredLanguage);
  const reason = (args.reasonCode as TemplateKey) in TEMPLATES.en
    ? (args.reasonCode as TemplateKey)
    : "CUSTOMER_NOT_REACHABLE";

  const text = TEMPLATES[language][reason]
    .replaceAll("{name}", safeName(args.customerName))
    .replaceAll("{awb}", args.awb);

  return { language, text };
}
