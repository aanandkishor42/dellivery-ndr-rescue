// Display policy for the ops conversation view "Extracted fields".
// The street address (line1, landmark) is masked; city and pincode are
// shown; dates and times (date, slot) are not masked.

const STREET_ADDRESS_FIELDS = new Set(["line1", "landmark"]);

export function displayCollected(collected) {
  const out = {};
  for (const [key, value] of Object.entries(collected ?? {})) {
    if (STREET_ADDRESS_FIELDS.has(key)) {
      out[key] = "******";
    } else {
      out[key] = value;
    }
  }
  return out;
}
