import { NextRequest } from 'next/server';
import { handleMealExport } from '@/lib/mealExportServer';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

/** Read-only export (GET, no CSRF needed): one trainee, <= 31 days per call. See docs/WORKFLOWS.md "Meal export". */
export const GET = withTelemetryHandler('/api/admin/meals-export', async (request: NextRequest, ctx) =>
  handleMealExport(request, ctx, 'admin')
);
