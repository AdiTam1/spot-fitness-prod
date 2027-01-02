'use client';

import React, { useEffect, useState } from 'react';
import { MAX_UNIT_GRAMS } from '@/lib/itemLimits';
import { Modal, NumberInput, Select, TextInput, Textarea } from '@mantine/core';
import {
  Camera,
  Check,
  Image as ImageIcon,
  Loader2,
  Pencil,
  Plus,
  Ruler,
  Sparkles,
  Trash2,
  Utensils,
  X,
} from 'lucide-react';
import {
  ReferenceObjectKind,
  ServingToolKind,
  ServingToolShape,
  TraineeCustomUnit,
  TraineeServingTool,
} from '@/types/nutrition';
import { SegmentedPill } from './ui/SegmentedPill';
import { hasLengthAndWidth, SERVING_TOOL_SHAPES, servingToolSizeLabel } from '@/lib/servingToolContext';
import { compressMealImage } from '@/utils/imageCompression';
import { uploadCompressedDataUrlToStorage } from '@/lib/mediaUploadClient';
import { parseOptionalDecimal } from '@/lib/numericInput';

interface ServingToolsManagerModalProps {
  opened: boolean;
  onClose: () => void;
  tools: TraineeServingTool[];
  customUnits: TraineeCustomUnit[];
  geminiApiKey?: string;
  initialSection?: 'tools' | 'units';
  zIndex?: number;
  onSave: (payload: {
    customServingTools?: TraineeServingTool[];
    customFoodUnits?: TraineeCustomUnit[];
  }) => Promise<{ error?: string }>;
}

const TOOL_KIND_OPTIONS: { value: ServingToolKind; label: string }[] = [
  { value: 'plate', label: 'צלחת' },
  { value: 'bowl', label: 'קערה / מרקייה' },
  { value: 'box', label: 'קופסת אוכל / משלוח' },
  { value: 'cup', label: 'כוס / ספל' },
  { value: 'spoon', label: 'כף / מצקת' },
  { value: 'custom', label: 'כלי אחר' },
];

const REFERENCE_OBJECT_OPTIONS: { value: ReferenceObjectKind; label: string }[] = [
  {
    value: 'credit-card',
    label: 'רב-קו / כרטיס מועדון / אשראי הפוך (8.56×5.4 ס"מ — המדויק ביותר)',
  },
  { value: 'coin-10', label: 'מטבע 10 ש"ח (קוטר 23 מ"מ)' },
  { value: 'coin-5', label: 'מטבע 5 ש"ח (קוטר 24 מ"מ)' },
  { value: 'cutlery', label: 'סכו"ם רגיל ליד הכלי (~19 ס"מ, הערכה כללית)' },
  { value: 'none', label: 'ללא אובייקט ייחוס (הערכה לפי פרופורציות)' },
];

export function ServingToolsManagerModal({
  opened,
  onClose,
  tools,
  customUnits,
  geminiApiKey,
  initialSection = 'tools',
  zIndex = 240,
  onSave,
}: ServingToolsManagerModalProps) {
  const [section, setSection] = useState<'tools' | 'units'>(initialSection);
  useEffect(() => {
    if (opened && initialSection) {
      setSection(initialSection);
    }
  }, [opened, initialSection]);
  const [measureMode, setMeasureMode] = useState<'manual' | 'ai'>('ai');

  // שדות הוספת / מדידת כלי
  const [toolName, setToolName] = useState('');
  const [toolKind, setToolKind] = useState<ServingToolKind>('plate');
  const [toolShape, setToolShape] = useState<ServingToolShape>('round');
  const [widthCm, setWidthCm] = useState<number | string>('');
  const [diameterCm, setDiameterCm] = useState<number | string>(26);
  const [depthCm, setDepthCm] = useState<number | string>(3);
  const [volumeMl, setVolumeMl] = useState<number | string>(750);
  const [defaultFoodGrams, setDefaultFoodGrams] = useState<number | string>(220);
  const [emptyWeightGrams, setEmptyWeightGrams] = useState<number | string>('');
  const [toolNotes, setToolNotes] = useState('');
  const [editingToolId, setEditingToolId] = useState<string | null>(null);

  // מצב מדידה עם AI
  const [refObject, setRefObject] = useState<ReferenceObjectKind>('credit-card');
  const [toolImages, setToolImages] = useState<
    { dataUrl: string; angle: 'top-down' | 'side-45'; sizeKB: number }[]
  >([]);
  const [measuringAi, setMeasuringAi] = useState(false);
  const [aiResultNote, setAiResultNote] = useState<{
    msg: string;
    isError?: boolean;
    engine?: string;
    isFallback?: boolean;
  } | null>(null);
  const [measuredByAiFlag, setMeasuredByAiFlag] = useState(false);

  // שדות הוספת יחידת מידה אישית בגרם
  const [unitName, setUnitName] = useState('');
  const [unitKeyword, setUnitKeyword] = useState('');
  const [unitGrams, setUnitGrams] = useState<number | string>(180);
  const [saving, setSaving] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const handleUploadToolImages = async (
    e: React.ChangeEvent<HTMLInputElement>,
    defaultAngle: 'top-down' | 'side-45'
  ) => {
    const files = Array.from(e.target.files || []).slice(0, 3 - toolImages.length);
    if (files.length === 0) return;
    setAiResultNote(null);
    try {
      const next: { dataUrl: string; angle: 'top-down' | 'side-45'; sizeKB: number }[] = [];
      for (let i = 0; i < files.length; i++) {
        const compressed = await compressMealImage(files[i], 900, 0.78);
        const uploadedUrl = await uploadCompressedDataUrlToStorage(
          compressed.dataUrl,
          { kind: 'tool' }
        );
        next.push({
          dataUrl: uploadedUrl,
          angle: toolImages.length + i === 0 ? defaultAngle : 'side-45',
          sizeKB: compressed.sizeKB,
        });
      }
      setToolImages((prev) => [...prev, ...next].slice(0, 3));
    } catch {
      setAiResultNote({ msg: 'לא ניתן לטעון את התמונה', isError: true });
    } finally {
      e.target.value = '';
    }
  };

  const runAiMeasureTool = async () => {
    if (toolImages.length === 0) {
      setAiResultNote({
        msg: 'העלה לפחות תמונה אחת של הכלי ליד אובייקט הייחוס (רצוי 2: מלמעלה + מהצד).',
        isError: true,
      });
      return;
    }
    setMeasuringAi(true);
    setAiResultNote(null);
    try {
      const res = await fetch('/api/ai/analyze-meal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'measure-tool',
          imageDataUrls: toolImages.map((im) => im.dataUrl),
          contextParams: {
            imageAngles: toolImages.map((im) => im.angle),
          },
          referenceObject: refObject,
          toolKind,
          toolName: toolName.trim() || undefined,
          customApiKey: geminiApiKey,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAiResultNote({
          msg: data.error || 'מדידת הכלי נכשלה — אפשר להזין ידנית',
          isError: true,
          isFallback: Boolean(data.isAiFallback),
        });
        return;
      }
      if (data.recommendedName && !toolName.trim()) {
        setToolName(String(data.recommendedName));
      }
      if (SERVING_TOOL_SHAPES.includes(data.shape)) {
        setToolShape(data.shape);
        setWidthCm(data.widthCm ? Number(data.widthCm) : '');
      }
      if (data.diameterCm) setDiameterCm(Number(data.diameterCm));
      if (data.depthCm) setDepthCm(Number(data.depthCm));
      if (data.volumeMl) setVolumeMl(Number(data.volumeMl));
      if (data.defaultFoodGrams) setDefaultFoodGrams(Number(data.defaultFoodGrams));
      setMeasuredByAiFlag(true);
      setAiResultNote({
        msg: data.confidenceNote || 'המידות חושבו בהצלחה — אפשר לדייק ידנית ולשמור.',
        engine: data.engine,
        isFallback: Boolean(data.isAiFallback),
      });
    } catch {
      setAiResultNote({
        msg: 'תקלת תקשורת במדידת הכלי עם AI',
        isError: true,
      });
    } finally {
      setMeasuringAi(false);
    }
  };

  const startEditTool = (tool: TraineeServingTool) => {
    setEditingToolId(tool.id);
    setToolName(tool.name);
    setToolKind(tool.kind);
    // A box saved before shapes existed is most likely rectangular; the user sees the choice and can change it.
    setToolShape(tool.shape ?? (tool.kind === 'box' ? 'rect' : 'round'));
    setWidthCm(tool.widthCm ?? '');
    setDiameterCm(tool.diameterCm ?? '');
    setDepthCm(tool.depthCm ?? '');
    setVolumeMl(tool.volumeMl ?? '');
    setDefaultFoodGrams(tool.defaultFoodGrams ?? '');
    setEmptyWeightGrams(tool.emptyWeightGrams ?? '');
    setToolNotes(tool.notes ?? '');
    setToolImages([]);
    setMeasuredByAiFlag(false);
    setAiResultNote(null);
    setErrorBanner(null);
  };
  const clearToolForm = () => {
    setEditingToolId(null);
    setToolName('');
    setWidthCm('');
    setEmptyWeightGrams('');
    setToolNotes('');
    setToolImages([]);
    setMeasuredByAiFlag(false);
    setAiResultNote(null);
  };

  const handleAddTool = async () => {
    if (saving) return;
    const cleanName = toolName.trim();
    if (!cleanName) {
      setErrorBanner('יש להזין שם לכלי (למשל: צלחת לבנה גדולה)');
      return;
    }
    setSaving(true);
    setErrorBanner(null);
    try {
      const edited = tools.find((t) => t.id === editingToolId);
      const newTool: TraineeServingTool = {
        ...edited,
        id: edited?.id ?? `tool-${Date.now()}`,
        name: cleanName,
        kind: toolKind,
        shape: toolShape,
        diameterCm: Number(diameterCm) || undefined,
        widthCm: hasLengthAndWidth(toolShape) ? Number(widthCm) || undefined : undefined,
        depthCm: Number(depthCm) || undefined,
        volumeMl: Number(volumeMl) || undefined,
        defaultFoodGrams: Number(defaultFoodGrams) || undefined,
        emptyWeightGrams: Number(emptyWeightGrams) || undefined,
        notes: toolNotes.trim() || undefined,
        // An edit without a new measurement keeps what is known about the old one.
        ...(measuredByAiFlag || !edited
          ? {
              measuredByAi: measuredByAiFlag,
              referenceObject: measuredByAiFlag ? refObject : undefined,
              confidenceNote: aiResultNote && !aiResultNote.isError ? aiResultNote.msg : undefined,
            }
          : {}),
        updatedAt: new Date().toISOString(),
      };
      const nextTools = edited ? tools.map((t) => (t.id === edited.id ? newTool : t)) : [newTool, ...tools];
      const res = await onSave({ customServingTools: nextTools });
      if (res.error) {
        setErrorBanner(res.error);
        return;
      }
      clearToolForm();
    } catch {
      setErrorBanner('שגיאת תקשורת בשמירת הכלי — נסה שוב.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTool = async (toolId: string) => {
    if (saving) return;
    setSaving(true);
    setErrorBanner(null);
    try {
      const res = await onSave({
        customServingTools: tools.filter((t) => t.id !== toolId),
      });
      if (res.error) setErrorBanner(res.error);
      else if (toolId === editingToolId) clearToolForm();
    } catch {
      setErrorBanner('שגיאת תקשורת במחיקת הכלי — נסה שוב.');
    } finally {
      setSaving(false);
    }
  };

  const handleAddUnit = async () => {
    if (saving) return;
    const cleanName = unitName.trim();
    const parsedGrams = parseOptionalDecimal(unitGrams);
    if (!cleanName) {
      setErrorBanner('נא להזין שם יחידה (למשל: קערת האורז שלי)');
      return;
    }
    if (parsedGrams === undefined || parsedGrams <= 0) {
      setErrorBanner('נא להזין משקל תקין בגרם ליחידה');
      return;
    }
    const gramsNum = Math.max(1, Math.min(MAX_UNIT_GRAMS, Math.round(parsedGrams)));
    setSaving(true);
    setErrorBanner(null);
    try {
      const nextUnit: TraineeCustomUnit = {
        id: `unit-${Date.now()}`,
        unitName: cleanName,
        foodNameKeyword: unitKeyword.trim() || undefined,
        grams: gramsNum,
        updatedAt: new Date().toISOString(),
      };
      const res = await onSave({ customFoodUnits: [nextUnit, ...customUnits] });
      if (res.error) {
        setErrorBanner(res.error);
        return;
      }
      setUnitName('');
      setUnitKeyword('');
      setUnitGrams(180);
    } catch {
      setErrorBanner('שגיאת תקשורת בשמירת היחידה — נסה שוב.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteUnit = async (unitId: string) => {
    if (saving) return;
    setSaving(true);
    setErrorBanner(null);
    try {
      const res = await onSave({
        customFoodUnits: customUnits.filter((u) => u.id !== unitId),
      });
      if (res.error) setErrorBanner(res.error);
    } catch {
      setErrorBanner('שגיאת תקשורת במחיקת היחידה — נסה שוב.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      zIndex={zIndex}
      overlayProps={{ backgroundOpacity: 0.78, blur: 5 }}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Ruler size={16} color="currentColor" />
          <span style={{ fontWeight: 800, fontSize: 15 }}>
            ניהול כלים ויחידות מידה אישיות
          </span>
        </div>
      }
      centered
      radius="lg"
      size="lg"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* לשוניות משנה */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 6,
            background: 'var(--surface-2)',
            padding: 4,
            borderRadius: 18,
            border: '1px solid var(--line)',
          }}
        >
          <button
            type="button"
            onClick={() => setSection('tools')}
            style={{
              padding: '8px',
              borderRadius: 16,
              border: 'none',
              background: section === 'tools' ? 'var(--sel-bg)' : 'transparent',
              color: section === 'tools' ? 'var(--sel-text)' : 'var(--text-secondary)',
              fontSize: 12,
              fontWeight: 800,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
            }}
          >
            <Utensils size={14} />
            <span>צלחות וכלים ({tools.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSection('units')}
            style={{
              padding: '8px',
              borderRadius: 16,
              border: 'none',
              background: section === 'units' ? 'var(--sel-bg)' : 'transparent',
              color: section === 'units' ? 'var(--sel-text)' : 'var(--text-secondary)',
              fontSize: 12,
              fontWeight: 800,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
            }}
          >
            <Plus size={14} />
            <span>יחידות מידה בגרם ({customUnits.length})</span>
          </button>
        </div>

        {errorBanner && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: 16,
              background: 'rgba(239, 68, 68, 0.14)',
              border: '1px solid rgba(239, 68, 68, 0.35)',
              color: 'var(--danger-text)',
              fontSize: 12,
              fontWeight: 600,
            }}
          >
            {errorBanner}
          </div>
        )}

        {section === 'tools' ? (
          <>
            {/* בחירת מצב: מדידה בעזרת AI מול הזנה ידנית */}
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                onClick={() => setMeasureMode('ai')}
                className={measureMode === 'ai' ? 'btn-volt' : 'btn-surface'}
                style={{
                  flex: 1,
                  padding: '7px 10px',
                  fontSize: 12,
                  fontWeight: 700,
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 6,
                }}
              >
                <Sparkles size={13} />
                <span>מדידה חכמה עם AI + ייחוס</span>
              </button>
              <button
                type="button"
                onClick={() => setMeasureMode('manual')}
                className={measureMode === 'manual' ? 'btn-volt' : 'btn-surface'}
                style={{
                  flex: 1,
                  padding: '7px 10px',
                  fontSize: 12,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                הזנה ידנית של המידות
              </button>
            </div>

            {measureMode === 'ai' && (
              <div
                style={{
                  background: 'var(--surface-2)',
                  border: '1px solid var(--line-2)',
                  borderRadius: 20,
                  padding: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                {/* מדריך צילום מדעי לדיוק מירבי */}
                <div
                  style={{
                    fontSize: 12,
                    lineHeight: 1.5,
                    color: 'var(--text-secondary)',
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    borderRadius: 16,
                    padding: '8px 10px',
                  }}
                >
                  <b style={{ color: 'var(--text)' }}>
                    כללי צילום לדיוק הגבוה ביותר (מבוסס מחקר Vision AI):
                  </b>
                  <br />
                  1. הנח <b>רב-קו / כרטיס מועדון / אשראי הפוך</b> שטוח על השולחן צמוד לכלי (שכל 4 הפינות גלויות, עדיף ללא סכו״ם כי סכו״ם משתנה ב-25%).
                  <br />
                  2. צלם בעדשת <b>1× רגילה</b> (~40 ס״מ מרחק, ללא פלאש וללא השתקפות).
                  <br />
                  3. מומלץ להעלות <b>2 תמונות</b>: אחת <b>90° ישר מלמעלה</b> (לקוטר) + אחת <b>בזווית ~35°-45° מהצד</b> (לעומק ונפח).
                </div>

                <Select
                  size="xs"
                  label="בחר אובייקט ייחוס שהוצב ליד הכלי"
                  value={refObject}
                  onChange={(v) => setRefObject((v as ReferenceObjectKind) || 'credit-card')}
                  data={REFERENCE_OBJECT_OPTIONS}
                />

                {toolImages.length > 0 && (
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {toolImages.map((im, idx) => (
                      <div
                        key={idx}
                        style={{
                          position: 'relative',
                          width: 84,
                          height: 84,
                          borderRadius: 16,
                          overflow: 'hidden',
                          border: '1px solid var(--line)',
                        }}
                      >
                        <img
                          src={im.dataUrl}
                          alt={`תמונת כלי ${idx + 1}`}
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setToolImages((prev) => prev.filter((_, i) => i !== idx))
                          }
                          style={{
                            position: 'absolute',
                            top: 3,
                            right: 3,
                            width: 18,
                            height: 18,
                            borderRadius: '50%',
                            background: 'rgba(0,0,0,0.75)',
                            color: '#fff',
                            border: 'none',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            cursor: 'pointer',
                          }}
                        >
                          <X size={11} />
                        </button>
                        <span
                          style={{
                            position: 'absolute',
                            bottom: 2,
                            left: 2,
                            right: 2,
                            fontSize: 12,
                            textAlign: 'center',
                            background: 'rgba(0,0,0,0.72)',
                            color: 'var(--accent-volt)',
                            borderRadius: 4,
                            padding: '1px 2px',
                          }}
                        >
                          {im.angle === 'top-down' ? '90° מלמעלה' : 'צד ~45°'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <label
                    className="btn-surface"
                    style={{
                      flex: 1,
                      minWidth: 120,
                      padding: '7px 10px',
                      fontSize: 12,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <ImageIcon size={13} color="var(--text-2)" />
                    <span>בחר מהגלריה (עד 3)</span>
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      hidden
                      onChange={(e) => handleUploadToolImages(e, 'top-down')}
                    />
                  </label>
                  <label
                    className="btn-surface"
                    style={{
                      flex: 1,
                      minWidth: 120,
                      padding: '7px 10px',
                      fontSize: 12,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 5,
                      cursor: 'pointer',
                    }}
                  >
                    <Camera size={13} color="currentColor" />
                    <span>צלם עכשיו</span>
                    <input
                      type="file"
                      accept="image/*"
                      capture="environment"
                      hidden
                      onChange={(e) =>
                        handleUploadToolImages(
                          e,
                          toolImages.length === 0 ? 'top-down' : 'side-45'
                        )
                      }
                    />
                  </label>
                </div>

                <button
                  type="button"
                  disabled={measuringAi || toolImages.length === 0}
                  onClick={runAiMeasureTool}
                  className="btn-volt"
                  style={{
                    padding: '9px',
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    gap: 6,
                    cursor: 'pointer',
                  }}
                >
                  {measuringAi ? (
                    <Loader2 size={14} className="spot-spinner" />
                  ) : (
                    <Sparkles size={14} />
                  )}
                  <span>
                    {measuringAi ? 'מודד כלי ביחס לייחוס...' : 'מדוד מידות הכלי עם AI'}
                  </span>
                </button>

                {aiResultNote && (
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 16,
                      fontSize: 12,
                      fontWeight: 600,
                      background: aiResultNote.isError
                        ? 'rgba(239, 68, 68, 0.14)'
                        : 'var(--fill-1)',
                      border: aiResultNote.isError
                        ? '1px solid rgba(239, 68, 68, 0.35)'
                        : '1px solid var(--line-2)',
                      color: aiResultNote.isError ? 'var(--danger-text)' : 'var(--accent-volt)',
                    }}
                  >
                    {aiResultNote.msg}
                    {aiResultNote.engine && (
                      <div style={{ fontSize: 12, opacity: 0.85, marginTop: 3 }}>
                        {aiResultNote.isFallback
                          ? `לא AI · Fallback (${aiResultNote.engine})`
                          : `✨ AI · ${aiResultNote.engine}`}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* שדות מידות הכלי (זמין תמיד לעריכה ידנית או אחרי מדידת AI) */}
            <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 0.8fr', gap: 8 }}>
              <TextInput
                size="xs"
                label="שם הכלי"
                placeholder="למשל: קערת פסטה כחולה"
                value={toolName}
                onChange={(e) => setToolName(e.currentTarget.value)}
              />
              <Select
                size="xs"
                label="סוג כלי"
                value={toolKind}
                onChange={(v) => {
                  setToolKind((v as ServingToolKind) || 'plate');
                  if (v === 'box') setToolShape('rect');
                }}
                data={TOOL_KIND_OPTIONS}
              />
            </div>

            <SegmentedPill<ServingToolShape>
              ariaLabel="צורת הכלי"
              size="sm"
              value={toolShape}
              onChange={setToolShape}
              options={[
                { value: 'round', label: 'עגול' },
                { value: 'oval', label: 'אליפסה' },
                { value: 'rect', label: 'מלבני' },
              ]}
            />
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: hasLengthAndWidth(toolShape) ? 'repeat(2, 1fr)' : 'repeat(3, 1fr)',
                gap: 6,
              }}
            >
              <NumberInput
                size="xs"
                label={hasLengthAndWidth(toolShape) ? 'אורך (ס"מ)' : 'קוטר (ס"מ)'}
                value={diameterCm}
                onChange={setDiameterCm}
                min={2}
                max={55}
                clampBehavior="none"
              />
              {hasLengthAndWidth(toolShape) && (
                <NumberInput
                  size="xs"
                  label='רוחב (ס"מ)'
                  value={widthCm}
                  onChange={setWidthCm}
                  min={2}
                  max={60}
                  clampBehavior="none"
                />
              )}
              <NumberInput
                size="xs"
                label='עומק (ס"מ)'
                value={depthCm}
                onChange={setDepthCm}
                min={0.5}
                max={35}
                step={0.5}
                clampBehavior="none"
              />
              <NumberInput
                size="xs"
                label='נפח מלא (מ"ל)'
                value={volumeMl}
                onChange={setVolumeMl}
                min={10}
                max={4000}
                step={25}
                clampBehavior="none"
              />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 6 }}>
              <NumberInput
                size="xs"
                label="משקל הכלי ריק (גרם)"
                placeholder="בלי אוכל, לא חובה"
                value={emptyWeightGrams}
                onChange={setEmptyWeightGrams}
                min={1}
                max={MAX_UNIT_GRAMS}
                clampBehavior="none"
              />
              <NumberInput
                size="xs"
                label="אוכל במילוי רגיל (גרם)"
                value={defaultFoodGrams}
                onChange={setDefaultFoodGrams}
                min={10}
                max={2000}
                step={10}
                clampBehavior="none"
              />
            </div>

            <div style={{ fontSize: 12, lineHeight: 1.45, color: 'var(--text-secondary)' }}>
              הנפח והמילוי הרגיל מתארים כמה נכנס בכלי, לא כמה אכלת. ה-AI לא יתייחס אליהם כמשקל הארוחה.
            </div>

            <Textarea
              size="xs"
              placeholder="הערה אופציונלית (למשל: ממלאים עד הפס הפנימי)"
              value={toolNotes}
              onChange={(e) => setToolNotes(e.currentTarget.value)}
              minRows={1}
            />

            <button
              type="button"
              disabled={saving || !toolName.trim()}
              onClick={handleAddTool}
              className="btn-volt"
              style={{
                padding: '9px',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                cursor: 'pointer',
              }}
            >
              {saving ? (
                <Loader2 size={14} className="spot-spinner" />
              ) : (
                <Check size={14} />
              )}
              <span>{editingToolId ? 'שמור שינויים בכלי' : 'שמור כלי לספרייה'}</span>
            </button>
            {editingToolId && (
              <button
                type="button"
                disabled={saving}
                onClick={clearToolForm}
                className="btn-surface"
                style={{ padding: '8px', fontSize: 12, cursor: 'pointer' }}
              >
                ביטול עריכה
              </button>
            )}

            {/* רשימת הכלים השמורים */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 200, overflowY: 'auto' }}>
              {tools.map((tool) => (
                <div
                  key={tool.id}
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    borderRadius: 18,
                    padding: '8px 12px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 8,
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <span>{tool.name}</span>
                      {tool.measuredByAi && (
                        <span
                          style={{
                            fontSize: 12,
                            padding: '1px 6px',
                            borderRadius: 999,
                            background: 'var(--surface-2)',
                            color: 'var(--accent-volt)',
                          }}
                        >
                          נמדד ב-AI
                        </span>
                      )}
                    </div>
                    <div className="num-mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                      {[
                        servingToolSizeLabel(tool),
                        tool.depthCm ? `עומק ${tool.depthCm} ס״מ` : '',
                        tool.volumeMl ? `${tool.volumeMl} מ״ל` : '',
                        tool.defaultFoodGrams ? `מילוי רגיל ${tool.defaultFoodGrams} ג׳ אוכל` : '',
                        tool.emptyWeightGrams ? `כלי ריק ${tool.emptyWeightGrams} ג׳` : '',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => startEditTool(tool)}
                    disabled={saving}
                    className="btn-surface"
                    aria-label={`ערוך את ${tool.name}`}
                    style={{
                      width: 28,
                      height: 28,
                      padding: 0,
                      marginInlineStart: 'auto',
                      flexShrink: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <Pencil size={12} />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteTool(tool.id)}
                    disabled={saving}
                    className="btn-surface"
                    style={{
                      width: 28,
                      height: 28,
                      padding: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <Trash2 size={12} color="var(--danger-text)" />
                  </button>
                </div>
              ))}
            </div>
          </>
        ) : (
          <>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              יחידות המידה שתגדיר כאן יופיעו אוטומטית בבחירת היחידות של מאגר המזון ובפענוח ה-AI.
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1.2fr 0.8fr 0.7fr', gap: 8 }}>
              <TextInput
                size="xs"
                label="שם היחידה"
                placeholder="למשל: מצקת אורז שלי"
                value={unitName}
                onChange={(e) => setUnitName(e.currentTarget.value)}
              />
              <TextInput
                size="xs"
                label="למזון (אופציונלי)"
                placeholder="למשל: פסטה / אורז"
                value={unitKeyword}
                onChange={(e) => setUnitKeyword(e.currentTarget.value)}
              />
              <NumberInput
                size="xs"
                label="משקל בגרם"
                placeholder="180"
                value={unitGrams}
                onChange={setUnitGrams}
                min={1}
                max={MAX_UNIT_GRAMS}
                step={5}
                clampBehavior="none"
              />
            </div>

            <button
              type="button"
              disabled={saving || !unitName.trim()}
              onClick={handleAddUnit}
              className="btn-volt"
              style={{
                padding: '9px',
                fontSize: 12,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                cursor: 'pointer',
              }}
            >
              {saving ? (
                <Loader2 size={14} className="spot-spinner" />
              ) : (
                <Plus size={14} />
              )}
              <span>הוסף יחידת מידה</span>
            </button>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 240, overflowY: 'auto' }}>
              {customUnits.map((u) => (
                <div
                  key={u.id}
                  style={{
                    background: 'var(--surface-2)',
                    border: '1px solid var(--line)',
                    borderRadius: 18,
                    padding: '8px 12px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12, fontWeight: 700 }}>
                      {u.unitName}{' '}
                      <span className="num-mono" style={{ color: 'var(--accent-volt)' }}>
                        ({u.grams}g)
                      </span>
                    </div>
                    {u.foodNameKeyword && (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                        מותאם ל: {u.foodNameKeyword}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => handleDeleteUnit(u.id)}
                    disabled={saving}
                    className="btn-surface"
                    style={{
                      width: 28,
                      height: 28,
                      padding: 0,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                    }}
                  >
                    <Trash2 size={12} color="var(--danger-text)" />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
