import type { SupportedLanguage } from "../conversations/opening.js";

export function getReminderTemplate(language: SupportedLanguage): string {
  switch (language) {
    case "hi":
      return "नमस्ते, आपकी डिलीवरी के अनुरोध पर हमें आपका कोई जवाब नहीं मिला। यदि आप अभी भी सहायता चाहते हैं, तो हमारी टीम आपसे संपर्क करेगी।";
    case "hinglish":
      return "Namaste, aapke delivery request par humein aapka reply nahi mila. Agar aapko abhi bhi help chahiye, to hamari team aapse follow-up karegi.";
    case "ta":
      return "வணக்கம், உங்கள் டெலிவரி கோரிக்கைக்கு பதில் கிடைக்கவில்லை. உங்களுக்கு இன்னும் உதவி தேவைப்பட்டால், எங்கள் குழு உங்களை தொடர்புகொள்ளும்.";
    case "en":
    default:
      return "Hello, we have not heard back about your delivery request. If you still need help, our team will follow up with you.";
  }
}
