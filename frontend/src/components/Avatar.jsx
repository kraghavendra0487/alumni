// A round badge with a person's initials. The colour comes from the name, so the
// same person always gets the same colour.

function initials(name) {
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  const first = words[0][0];
  const last = words.length > 1 ? words[words.length - 1][0] : "";
  return (first + last).toUpperCase();
}

function hue(name) {
  let sum = 0;
  for (const ch of String(name || "")) sum = (sum * 31 + ch.codePointAt(0)) % 360;
  return Math.round(sum / 30) * 30; // twelve colours
}

export default function Avatar({ name, large = false }) {
  return (
    <span className={large ? "avatar large" : "avatar"} style={{ "--hue": hue(name) }} aria-hidden="true">
      {initials(name)}
    </span>
  );
}
