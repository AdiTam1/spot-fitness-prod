/**
 * What picking a saved serving tool (plate, bowl, box) adds to an AI meal analysis, and how the AI is told to read it.
 * One builder for the app's serving-tool chip and the MCP `serving_tool_id`, so both reach the AI the same way.
 *
 * Three numbers that must never be confused:
 * - volumeMl: what the tool holds when FULL. Says nothing about how full it is now.
 * - defaultFoodGrams: food it usually holds (a habit, set by the user or estimated). Never a report about this meal.
 * - emptyWeightGrams: the tool itself, without food. Subtracted from a weight that was taken together with the tool.
 *
 * Whether a weight the user gave includes the tool is asked (needsWeightBasis), never guessed. Pure: client and server.
 */
import type { AiContextParams, ServingToolShape, TraineeCustomUnit, TraineeServingTool } from '@/types/nutrition';

export const SERVING_TOOL_SHAPES: readonly ServingToolShape[] = ['round', 'oval', 'rect'];

/** Measured by length and width, not by a diameter. */
export const hasLengthAndWidth = (shape: ServingToolShape | undefined): boolean => shape === 'rect' || shape === 'oval';

export function withServingTool(
  ctx: AiContextParams,
  tool: TraineeServingTool,
  customUnits: TraineeCustomUnit[]
): AiContextParams {
  return {
    ...withoutServingTool(ctx),
    servingToolId: tool.id,
    servingToolLabel: tool.name,
    servingToolKind: tool.kind,
    servingToolShape: tool.shape,
    servingToolDiameterCm: tool.diameterCm,
    servingToolWidthCm: hasLengthAndWidth(tool.shape) ? tool.widthCm : undefined,
    servingToolDepthCm: tool.depthCm,
    servingToolVolumeMl: tool.volumeMl,
    servingToolTypicalFoodGrams: tool.defaultFoodGrams,
    servingToolEmptyWeightGrams: tool.emptyWeightGrams,
    customUnits,
  };
}

export function withoutServingTool(ctx: AiContextParams): AiContextParams {
  return {
    ...dropAutoPortion(ctx),
    servingToolId: undefined,
    servingToolLabel: undefined,
    servingToolKind: undefined,
    servingToolShape: undefined,
    servingToolDiameterCm: undefined,
    servingToolWidthCm: undefined,
    servingToolDepthCm: undefined,
    servingToolVolumeMl: undefined,
    servingToolTypicalFoodGrams: undefined,
    servingToolEmptyWeightGrams: undefined,
    reportedWeightBasis: undefined,
  };
}

/**
 * Until 2027-01 picking a tool wrote its usual portion into the "reported amount" field ("כ-450 גרם (מגשית)"), so the
 * AI took it for the user's own report. Drafts, saved meals and open tabs may still hold that text: drop exactly it.
 */
export function dropAutoPortion(ctx: AiContextParams): AiContextParams {
  const m = typeof ctx.portionOrGrams === 'string' ? /^כ-\d+(?:\.\d+)? גרם \((.+)\)$/.exec(ctx.portionOrGrams.trim()) : null;
  return m && m[1] === ctx.servingToolLabel ? { ...ctx, portionOrGrams: undefined } : ctx;
}

/** A weight ("300 גרם", "300g", "0.5 ק״ג"), not a volume, a count or a percentage. */
const WEIGHT_RE = /\d\s*(?:גרם|גר['׳]|גר(?![א-ת])|ג['׳]|ג(?![א-ת"״])|g\b|gr\b|grams?\b|ק["״]ג|קג(?![א-ת])|קילו|kg\b)/i;

/** A serving tool and a weight, but not whether the weight includes the tool: ask the user before the analysis. */
export function needsWeightBasis(ctx: AiContextParams, text: string | undefined): boolean {
  if (!ctx.servingToolLabel || ctx.reportedWeightBasis) return false;
  return WEIGHT_RE.test(text || '') || WEIGHT_RE.test(dropAutoPortion(ctx).portionOrGrams || '');
}

const positive = (v: unknown): number | undefined => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** Known weight of the tool, when the user said that the weights include it. */
export function toolWeightToSubtract(ctx: AiContextParams | undefined): number | undefined {
  return ctx?.servingToolLabel && ctx.reportedWeightBasis === 'with-tool' ? positive(ctx.servingToolEmptyWeightGrams) : undefined;
}

/**
 * The size seen from above, in words. A rectangular tool is never given a "diameter": a 23.5 x 11 cm box read as a
 * circle of 23.5 cm is 1.7 times too big. A box saved without a shape is said to be unknown.
 */
function sizeFromAbove(ctx: AiContextParams): string {
  const main = positive(ctx.servingToolDiameterCm);
  const width = positive(ctx.servingToolWidthCm);
  if (hasLengthAndWidth(ctx.servingToolShape)) {
    const oval = ctx.servingToolShape === 'oval';
    const name = oval ? 'אליפסה' : 'מלבני';
    if (main && width) return `${name}, אורך ${main} ס"מ, רוחב ${width} ס"מ`;
    const known = main ? `אורך ${main} ס"מ, הרוחב לא ידוע` : width ? `רוחב ${width} ס"מ, האורך לא ידוע` : '';
    return known ? `${name}, ${known}: הסק אותו מהתמונה או מהנפח ואל תניח ש${oval ? 'הכלי עגול' : 'הכלי עגול או ריבועי'}` : name;
  }
  if (!main) return '';
  const unknownShape = !ctx.servingToolShape && (ctx.servingToolKind === 'box' || ctx.servingToolKind === 'custom');
  return unknownShape ? `קוטר או אורך ${main} ס"מ, הצורה לא נשמרה: הסק אותה מהשם ומהתמונה` : `קוטר ${main} ס"מ`;
}

/** The same size for lists and chips in the app. */
export function servingToolSizeLabel(tool: Pick<TraineeServingTool, 'shape' | 'diameterCm' | 'widthCm'>): string {
  const sizes = hasLengthAndWidth(tool.shape) ? [tool.diameterCm, tool.widthCm].filter(Boolean) : tool.diameterCm ? [tool.diameterCm] : [];
  return sizes.length ? `${sizes.join('×')} ס״מ` : '';
}

/** The prompt lines about the serving tool (Hebrew, like the rest of the meal prompts). */
export function servingToolPromptLines(ctx: AiContextParams): string[] {
  if (!ctx.servingToolLabel) return [];
  const depth = positive(ctx.servingToolDepthCm);
  const volume = positive(ctx.servingToolVolumeMl);
  const typical = positive(ctx.servingToolTypicalFoodGrams);
  const empty = positive(ctx.servingToolEmptyWeightGrams);
  const dims = [sizeFromAbove(ctx), depth ? `עומק ${depth} ס"מ` : '', volume ? `נפח ${volume} מ"ל` : '']
    .filter(Boolean)
    .join(', ');
  const lines = [`- כלי הגשה בשימוש: ${ctx.servingToolLabel}${dims ? ` (${dims})` : ''}`];
  if (volume || typical) {
    lines.push(
      `- קיבולת הכלי, לא הכמות שנאכלה: ${[
        volume ? `הנפח (${volume} מ"ל) הוא כשהכלי מלא עד הסוף` : '',
        typical ? `${typical} גרם אוכל הם מילוי רגיל של הכלי (אוכל בלבד, לא משקל הכלי)` : '',
      ]
        .filter(Boolean)
        .join(', ')}. אלה נתונים כלליים על הכלי ולא דיווח על הארוחה הזו: הכלי יכול להיות מלא חלקית. הערך כמה הוא מלא בפועל לפי התמונה והטקסט, ואל תסמן כמות שנגזרה מהקיבולת כ-"reported".`
    );
  }
  if (empty) lines.push(`- משקל הכלי עצמו כשהוא ריק, בלי אוכל: ${empty} גרם. זה לא אוכל ואסור לספור אותו כמזון.`);
  if (ctx.reportedWeightBasis === 'with-tool') {
    lines.push(
      `- המשתמש אישר: המשקל שנתן או העריך כולל את הכלי. ממשקל כולל של המנה החסר ${
        empty ? `${empty} גרם (משקל הכלי הריק)` : 'את משקל הכלי הריק, שאינו ידוע: הערך אותו לפי סוג הכלי, החומר והמידות'
      } פעם אחת בלבד, ורק היתרה היא אוכל. זה גובר על כל כלל ששומר את הגרמים בדיוק כפי שנכתבו. אל תחסיר ממשקל של מרכיב בודד. ציין ב-summary כמה החסרת.`
    );
  } else if (ctx.reportedWeightBasis === 'food-only') {
    lines.push('- המשתמש אישר: המשקלים שנתן או העריך הם של האוכל בלבד, בלי הכלי. אל תחסיר את משקל הכלי.');
  } else {
    lines.push(
      '- אם המשתמש ציין משקל, לא נמסר אם הוא כולל את הכלי. אם הטקסט אומר זאת במפורש פעל לפיו; אחרת אל תחסיר דבר וכתוב ב-summary שלא ברור אם המשקל כולל את הכלי.'
    );
  }
  return lines;
}
