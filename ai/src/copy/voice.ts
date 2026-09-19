/**
 * What the companion says when the device has finished learning a voice, or
 * could not (ADR 0015 W-3b).
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * TWO LINES, AND ONLY TWO, because every line here costs eleven translations
 * (ADR 0015: "that is this slice's real budget"). The instructions — "say Hey
 * Shravaan three times" — are the model's, narrated from the tool result in
 * whatever language the conversation is in, because they carry the phrase and
 * the count, and a fixed sentence would have to be rewritten for each.
 *
 * These two are not the model's, because nothing is waiting for a reply when
 * they are said: the device reports minutes after the turn that asked, and the
 * only way to speak then is the proactive path, which takes a prepared
 * sentence and never runs a turn.
 *
 * THEY PROMISE NOTHING ABOUT SECURITY. "I'll know your voice" and not "only you
 * can use me now": a non-match withholds a few writes and refuses nothing, and
 * a sentence that sounded like a lock would be a lie about what was built.
 *
 * ⚠ ALL ELEVEN ARE `draft`, Hindi and English included: nobody has reviewed
 * them. The voice capability reports them at boot.
 * ─────────────────────────────────────────────────────────────────────────────
 */

import { draft, type Catalogue, type ReviewEntry } from "../i18n/types.ts";
import { reviewPending } from "../i18n/resolve.ts";

export type VoiceKey = "enrolled" | "enrol_failed";

/** The companion is Shubh, a masculine voice: see refusals.ts before changing it. */
export const VOICE_COPY: Catalogue<VoiceKey> = {
  enrolled: {
    "hi-IN": draft("हो गया — अब मैं आपकी आवाज़ पहचान लूँगा।"),
    "en-IN": draft("Done — I'll know your voice now."),
    "bn-IN": draft("হয়ে গেছে — এখন আমি আপনার গলা চিনতে পারব।"),
    "ta-IN": draft("முடிந்தது — இனி உங்கள் குரலை நான் அடையாளம் காண்பேன்."),
    "te-IN": draft("అయిపోయింది — ఇప్పుడు మీ గొంతును నేను గుర్తుపడతాను."),
    "gu-IN": draft("થઈ ગયું — હવે હું તમારો અવાજ ઓળખી લઈશ."),
    "kn-IN": draft("ಆಯಿತು — ಇನ್ನು ನಿಮ್ಮ ಧ್ವನಿಯನ್ನು ನಾನು ಗುರುತಿಸುತ್ತೇನೆ."),
    "ml-IN": draft("കഴിഞ്ഞു — ഇനി നിങ്ങളുടെ ശബ്ദം ഞാൻ തിരിച്ചറിയും."),
    "mr-IN": draft("झालं — आता मी तुमचा आवाज ओळखेन."),
    "pa-IN": draft("ਹੋ ਗਿਆ — ਹੁਣ ਮੈਂ ਤੁਹਾਡੀ ਆਵਾਜ਼ ਪਛਾਣ ਲਵਾਂਗਾ।"),
    "or-IN": draft("ହୋଇଗଲା — ଏବେ ମୁଁ ଆପଣଙ୍କ ସ୍ୱର ଚିହ୍ନିପାରିବି।"),
  },
  enrol_failed: {
    "hi-IN": draft("माफ़ कीजिए, मैं ठीक से सुन नहीं पाया। बाद में फिर कोशिश करते हैं।"),
    "en-IN": draft("Sorry, I couldn't hear that clearly enough. Let's try again later."),
    "bn-IN": draft("দুঃখিত, আমি ঠিকমতো শুনতে পাইনি। পরে আবার চেষ্টা করব।"),
    "ta-IN": draft("மன்னிக்கவும், சரியாகக் கேட்கவில்லை. பிறகு மீண்டும் முயற்சிப்போம்."),
    "te-IN": draft("క్షమించండి, సరిగ్గా వినపడలేదు. తర్వాత మళ్ళీ ప్రయత్నిద్దాం."),
    "gu-IN": draft("માફ કરજો, હું બરાબર સાંભળી ન શક્યો. પછી ફરી પ્રયત્ન કરીશું."),
    "kn-IN": draft("ಕ್ಷಮಿಸಿ, ಸರಿಯಾಗಿ ಕೇಳಿಸಲಿಲ್ಲ. ನಂತರ ಮತ್ತೆ ಪ್ರಯತ್ನಿಸೋಣ."),
    "ml-IN": draft("ക്ഷമിക്കണം, ശരിയായി കേട്ടില്ല. പിന്നീട് വീണ്ടും ശ്രമിക്കാം."),
    "mr-IN": draft("माफ करा, मला नीट ऐकू आलं नाही. नंतर पुन्हा प्रयत्न करूया."),
    "pa-IN": draft("ਮਾਫ਼ ਕਰਨਾ, ਮੈਂ ਠੀਕ ਤਰ੍ਹਾਂ ਸੁਣ ਨਹੀਂ ਸਕਿਆ। ਬਾਅਦ ਵਿੱਚ ਫਿਰ ਕੋਸ਼ਿਸ਼ ਕਰਾਂਗੇ।"),
    "or-IN": draft("କ୍ଷମା କରିବେ, ମୁଁ ଠିକ୍ ଭାବେ ଶୁଣିପାରିଲି ନାହିଁ। ପରେ ପୁଣି ଚେଷ୍ଟା କରିବା।"),
  },
};

/** For the boot-time review report. */
export function pendingVoiceReview(): ReviewEntry[] {
  return reviewPending("voice", VOICE_COPY);
}
