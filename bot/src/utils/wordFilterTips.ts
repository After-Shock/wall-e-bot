/**
 * Rotating, supportive notes added to the DM when the word filter warns or mutes someone.
 * Each tip covers: try rephrasing the point/feeling, harsh words often come from emotions
 * we haven't named yet, and that's a normal human thing — no shame.
 */
export const WORD_FILTER_TIPS: readonly string[] = [
  "It sounds like something got under your skin, and that's okay. Try saying the same point again without the harsh words. Often the real message is clearer that way. Most people reach for hurtful words when a feeling hasn't been named yet. It's a very human thing, so don't be too hard on yourself.",
  "Strong feelings deserve to be heard. Could you try putting what you meant into different words? Swearing or slurs usually show up when we're frustrated and haven't quite figured out what we're feeling. That happens to everyone, and it doesn't make you a bad person.",
  "Take a breath. What were you actually trying to get across: frustration, hurt, disagreement? Name that and say it plainly. Lashing out is a normal reaction when emotions run ahead of us, and there's no need to feel bad about it.",
  "Your point probably still matters, it just got lost in the wording. Try rewriting it as \"I feel ___ because ___.\" Most hurtful language comes from not being in touch with what we're feeling in the moment. That's human, and you can absolutely try again.",
  "Here's a small challenge: say what you meant with zero swear words or put-downs. It's harder than it sounds and usually lands better. People often lash out when they're overwhelmed and haven't sorted out the feeling underneath. It's normal, so don't beat yourself up.",
  "Sometimes anger is covering something else, like feeling ignored, disrespected or worn out. If you can spot what's underneath, try sharing that instead. Using hurtful words when emotions are high is a really common human reaction. You're not alone in it.",
  "Everyone slips up when they're heated. Next time, try describing the situation and how it made you feel instead of using a harsh word for it. Hurtful language is usually a sign of emotions we haven't caught up with yet. That's completely normal and nothing to feel ashamed of.",
  "Want to give it another shot? Rephrase your message the way you'd say it to a friend you disagree with. Strong words tend to come out when we're not fully in touch with what we're feeling. That's part of being human, so go easy on yourself.",
  "It's okay to be upset, and the community still wants to hear you. Try swapping the harsh words for what you're actually feeling: annoyed, let down, confused, hurt. Most people lash out when they can't quite put a feeling into words. It's a normal human trait, so no need to feel bad.",
  "A quick trick: before you post, ask yourself \"what do I want them to understand?\" and write just that. Swearing and slurs often fill in for feelings we haven't named yet. Everyone does it sometimes, and it's okay.",
  "Your message got caught, but that doesn't mean your point was wrong. Try restating it without the derogatory language so people can actually engage with it. Lashing out usually means emotions are running the show for a moment. That's very human, so don't let it get you down.",
  "If you're frustrated, it's fine to just say \"this frustrates me\". That's often more powerful than any swear word. People reach for hurtful words when they're not fully in touch with what they feel. It's a normal thing and you shouldn't feel bad about it.",
  'Try this: wait a minute, then write the same idea as if a younger sibling were reading it. The core message usually survives and gets heard better. Using harsh words when emotions spike is something nearly everyone does. Be kind to yourself.',
  "Nobody's perfect. When feelings run high, words come out sharper than we mean them. If you can name what you were feeling and why, try sharing it that way instead. That reaction is completely human, and there's nothing to be ashamed of.",
  "You clearly care about what you were saying, and that's a good thing. See if you can express the same energy without the swearing or put-downs. Hurtful language usually comes from emotions we haven't fully recognized yet. It's normal and it happens to the best of us.",
];

const RULES_LINES: readonly string[] = [
  'For a refresher on what is and isn\'t okay here, check out <#{id}>.',
  'You can find the full community guidelines in <#{id}>.',
  'Take a peek at <#{id}> when you get a moment. It explains what we filter and why.',
  'Our rules live in <#{id}> if you want to see exactly what\'s expected.',
  'If you\'re unsure what crossed the line, <#{id}> has the details.',
];

const pick = <T>(list: readonly T[], rand: () => number): T => list[Math.floor(rand() * list.length)];

/** Random supportive tip, plus a rules-channel pointer when the guild has one set. */
export function pickWordFilterTip(rulesChannelId?: string | null, rand: () => number = Math.random): string {
  const tip = pick(WORD_FILTER_TIPS, rand);
  return rulesChannelId ? `${tip}\n\n${pick(RULES_LINES, rand).replace('{id}', rulesChannelId)}` : tip;
}
