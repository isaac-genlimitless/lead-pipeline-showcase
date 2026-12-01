// The scripted interview. The wording matters: the intake extractor (src/ai) maps each answer
// to a profile field by the keywords in the bot question just before it, so keep these keywords:
// "business name", "niche"/"industry", "offer", "ideal customer", "leads per month", "tone", "avoid".
export const QUESTIONS = [
  "What is your business name?",
  "What niche or industry are you in?",
  "What is the main offer you want to sell?",
  "Who is your ideal customer?",
  "How many new leads per month would you like to get?",
  "Which brand tone fits you best: friendly, premium, direct or playful?",
  "Is there anything you want us to avoid, such as words, topics or styles?",
] as const;
