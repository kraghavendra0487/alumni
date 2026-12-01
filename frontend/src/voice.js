// Speaking instead of typing, with the browser's own speech recognition.
//
// Privacy: where the browser can recognise speech on this computer, that is used and the audio
// never leaves it. Otherwise the browser sends the audio to its maker's servers (Google for
// Chrome, Microsoft for Edge) to be turned into text. Because questions here can name students,
// that is only done after the person has agreed to it once.

import { useEffect, useRef, useState } from "react";

const Recognition = typeof window !== "undefined" ? window.SpeechRecognition || window.webkitSpeechRecognition : null;
const CONSENT_KEY = "alumni.voiceOnline"; // "yes" once the person has agreed to online recognition
const LANGUAGES = ["en-IN", "en-US"];

export const voiceSupported = Boolean(Recognition);

// Finds a language this browser can recognise on the device, installing its pack if that is on offer.
async function localLanguage() {
  if (!Recognition?.available) return null;
  for (const lang of LANGUAGES) {
    try {
      const state = await Recognition.available({ langs: [lang], processLocally: true });
      if (state === "available") return lang;
      if ((state === "downloadable" || state === "downloading") && Recognition.install && (await Recognition.install({ langs: [lang], processLocally: true }))) return lang;
    } catch {
      // this language is not offered on the device: try the next
    }
  }
  return null;
}

// onText(text, final) is called as words are recognised: `final` is false while a phrase is still changing.
export function useVoice(onText) {
  const [state, setState] = useState("idle"); // idle | starting | listening
  const [where, setWhere] = useState(""); // "device" or "online", while listening
  const [problem, setProblem] = useState("");
  const recognition = useRef(null);
  const handler = useRef(onText);
  handler.current = onText;

  useEffect(() => () => recognition.current?.abort(), []);

  const stop = () => recognition.current?.stop();

  const start = async () => {
    if (!Recognition || state !== "idle") return;
    setProblem("");
    setState("starting");
    const local = await localLanguage();
    if (!local) {
      let agreed = false;
      try {
        agreed = localStorage.getItem(CONSENT_KEY) === "yes";
      } catch {
        // storage blocked: ask each time
      }
      if (!agreed) {
        agreed = window.confirm(
          "This browser cannot recognise speech on this computer, so it would send what you say to the browser maker's servers (Google for Chrome, Microsoft for Edge) to turn it into text.\n\nQuestions here can include students' names. Use voice typing anyway?"
        );
        if (!agreed) return setState("idle");
        try {
          localStorage.setItem(CONSENT_KEY, "yes");
        } catch {
          // asked again next time
        }
      }
    }
    const rec = new Recognition();
    rec.lang = local || LANGUAGES[0];
    rec.continuous = true;
    rec.interimResults = true;
    if (local) rec.processLocally = true;
    rec.onstart = () => {
      setWhere(local ? "device" : "online");
      setState("listening");
    };
    rec.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) handler.current(event.results[i][0].transcript, event.results[i].isFinal);
    };
    rec.onerror = (event) => {
      const reasons = {
        "not-allowed": "The microphone is blocked for this page. Allow it from the icon in the address bar.",
        "service-not-allowed": "Speech recognition is switched off in this browser.",
        "audio-capture": "No microphone was found.",
        network: "Speech recognition needs an internet connection in this browser, and it could not be reached.",
        "language-not-supported": "This browser cannot recognise English speech here.",
      };
      if (event.error !== "no-speech" && event.error !== "aborted") setProblem(reasons[event.error] || `Voice typing stopped (${event.error}).`);
    };
    rec.onend = () => {
      recognition.current = null;
      setState("idle");
      setWhere("");
      handler.current("", true); // settle any half-recognised phrase
    };
    recognition.current = rec;
    try {
      rec.start();
    } catch (e) {
      recognition.current = null;
      setState("idle");
      setProblem(`Voice typing could not start (${e.message}).`);
    }
  };

  return { state, where, problem, start, stop, toggle: () => (state === "idle" ? start() : stop()) };
}
