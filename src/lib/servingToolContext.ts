/**
 * What picking a saved serving tool adds to an AI meal analysis. One builder for the app's serving-tool chip and the
 * MCP `serving_tool_id`, so an agent's request reaches the AI exactly like a tap on the chip. Pure: client and server.
 */
import type { AiContextParams, TraineeCustomUnit, TraineeServingTool } from '@/types/nutrition';

export function withServingTool(
  ctx: AiContextParams,
  tool: TraineeServingTool,
  customUnits: TraineeCustomUnit[]
): AiContextParams {
  return {
    ...ctx,
    servingToolId: tool.id,
    servingToolLabel: tool.name,
    servingToolDiameterCm: tool.diameterCm,
    servingToolDepthCm: tool.depthCm,
    servingToolVolumeMl: tool.volumeMl,
    // The tool's usual portion, only when no portion was given already.
    portionOrGrams:
      !ctx.portionOrGrams && tool.defaultFoodGrams
        ? `כ-${tool.defaultFoodGrams} גרם (${tool.name})`
        : ctx.portionOrGrams,
    customUnits,
  };
}
