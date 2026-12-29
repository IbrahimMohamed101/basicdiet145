"use strict";

// Arabic names for the sales channels the cashier sells through. The published
// menu owns the label whenever it has one; this only names a channel the menu
// never labelled, so a printed day sheet never says "hungerstation" in Latin
// letters. Unknown ids fall through to the id itself rather than a guess.
// Same spellings as the dashboard's POS_CHANNEL_FALLBACK_LABELS, so one app is
// never called two different names between the screen and the printed sheet.
const CHANNEL_LABELS = Object.freeze({
  restaurant: "المطعم",
  hungerstation: "هنجرستيشن",
  keeta: "كيتا",
  jahez: "جاهز",
  ninja: "نينجا",
  marsool: "مرسول",
  toyou: "تو يو",
});

function channelLabel(channel) {
  if (!channel) return "";
  const id = String(channel.id ?? channel);
  return channel.label || CHANNEL_LABELS[id] || id;
}

module.exports = { CHANNEL_LABELS, channelLabel };
