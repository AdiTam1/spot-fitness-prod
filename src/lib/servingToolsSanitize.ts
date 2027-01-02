/** Validation of a trainee's serving tools (plates, bowls...) and custom units. Shared by /api/data and the MCP tools. */
import { generateSecureId, sanitizeNumber, sanitizeText } from '@/lib/serverAuth';
import { MAX_UNIT_GRAMS } from '@/lib/itemLimits';
import { hasLengthAndWidth, SERVING_TOOL_SHAPES } from '@/lib/servingToolContext';
import type { ReferenceObjectKind, ServingToolKind, TraineeCustomUnit, TraineeServingTool } from '@/types/nutrition';

const ALLOWED_TOOL_KINDS = new Set<ServingToolKind>([
  'plate',
  'bowl',
  'box',
  'cup',
  'spoon',
  'custom',
]);

const ALLOWED_REF_KINDS = new Set<ReferenceObjectKind>([
  'credit-card',
  'coin-10',
  'coin-5',
  'cutlery',
  'none',
]);

export function sanitizeServingTools(raw: unknown): TraineeServingTool[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 50)
    .map((item) => {
      const obj = (item || {}) as Partial<TraineeServingTool>;
      const name = sanitizeText(obj.name, 60);
      if (!name) return null;
      const kind = ALLOWED_TOOL_KINDS.has(obj.kind as ServingToolKind)
        ? (obj.kind as ServingToolKind)
        : 'plate';
      const refObj = ALLOWED_REF_KINDS.has(obj.referenceObject as ReferenceObjectKind)
        ? (obj.referenceObject as ReferenceObjectKind)
        : undefined;
      return {
        id: sanitizeText(obj.id, 60) || generateSecureId('tool'),
        name,
        kind,
        shape: obj.shape && SERVING_TOOL_SHAPES.includes(obj.shape) ? obj.shape : undefined,
        widthCm:
          hasLengthAndWidth(obj.shape) && obj.widthCm !== undefined
            ? sanitizeNumber(obj.widthCm, 2, 60, 0) || undefined
            : undefined,
        diameterCm:
          obj.diameterCm !== undefined
            ? sanitizeNumber(obj.diameterCm, 2, 60, 0) || undefined
            : undefined,
        depthCm:
          obj.depthCm !== undefined
            ? sanitizeNumber(obj.depthCm, 0.5, 40, 0) || undefined
            : undefined,
        volumeMl:
          obj.volumeMl !== undefined
            ? sanitizeNumber(obj.volumeMl, 5, 5000, 0) || undefined
            : undefined,
        defaultFoodGrams:
          obj.defaultFoodGrams !== undefined
            ? sanitizeNumber(obj.defaultFoodGrams, 1, MAX_UNIT_GRAMS, 0) || undefined
            : undefined,
        emptyWeightGrams:
          obj.emptyWeightGrams !== undefined
            ? sanitizeNumber(obj.emptyWeightGrams, 1, MAX_UNIT_GRAMS, 0) || undefined
            : undefined,
        notes: obj.notes ? sanitizeText(obj.notes, 180) : undefined,
        measuredByAi: Boolean(obj.measuredByAi),
        referenceObject: refObj,
        confidenceNote: obj.confidenceNote
          ? sanitizeText(obj.confidenceNote, 180)
          : undefined,
        updatedAt: new Date().toISOString(),
      } as TraineeServingTool;
    })
    .filter((x): x is TraineeServingTool => Boolean(x));
}

export function sanitizeCustomUnits(raw: unknown): TraineeCustomUnit[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .slice(0, 80)
    .map((item) => {
      const obj = (item || {}) as Partial<TraineeCustomUnit>;
      const unitName = sanitizeText(obj.unitName, 60);
      if (!unitName) return null;
      return {
        id: sanitizeText(obj.id, 60) || generateSecureId('unit'),
        unitName,
        foodNameKeyword: obj.foodNameKeyword
          ? sanitizeText(obj.foodNameKeyword, 60)
          : undefined,
        grams: sanitizeNumber(obj.grams, 1, MAX_UNIT_GRAMS, 100),
        servingToolId: obj.servingToolId
          ? sanitizeText(obj.servingToolId, 60)
          : undefined,
        notes: obj.notes ? sanitizeText(obj.notes, 140) : undefined,
        updatedAt: new Date().toISOString(),
      } as TraineeCustomUnit;
    })
    .filter((x): x is TraineeCustomUnit => Boolean(x));
}

