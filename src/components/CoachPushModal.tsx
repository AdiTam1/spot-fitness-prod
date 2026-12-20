'use client';

import React, { useEffect, useState } from 'react';
import { Modal, Select, TextInput, Textarea } from '@mantine/core';
import {
  Bell,
  Send,
  Smartphone,
  AlertTriangle,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import { DayType, TraineeProfile } from '@/types/nutrition';
import {
  decodeCombinedSlotKey,
  encodeCombinedSlotKey,
  getCombinedTraineeMealSlots,
} from '@/lib/mealSlots';

interface CoachPushModalProps {
  opened: boolean;
  onClose: () => void;
  trainee: TraineeProfile | null;
  todayIso: string;
  onPushSent?: () => void;
}

export function CoachPushModal({
  opened,
  onClose,
  trainee,
  todayIso,
  onPushSent,
}: CoachPushModalProps) {
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [targetScreen, setTargetScreen] = useState<
    'meal' | 'journal' | 'metrics' | 'profile'
  >('meal');
  const [targetMealSlotKey, setTargetMealSlotKey] = useState<string>('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    text: string;
  } | null>(null);

  const mealSlots = getCombinedTraineeMealSlots(trainee || undefined);
  const firstSlotKey =
    mealSlots[0]?.optionKey ||
    encodeCombinedSlotKey(
      'workout',
      trainee?.workoutTemplate?.meals?.[0]?.id || 'meal-1'
    );
  const breakfastSlot =
    mealSlots.find((m) => m.name.includes('בוקר')) || mealSlots[0];
  const breakfastSlotKey = breakfastSlot?.optionKey || firstSlotKey;
  const breakfastSlotName = breakfastSlot?.name || 'ארוחת בוקר';
  const lunchSlot =
    mealSlots.find((m) => m.name.includes('צהר')) ||
    mealSlots[1] ||
    mealSlots[0];
  const lunchSlotKey = lunchSlot?.optionKey || firstSlotKey;

  const activeTraineeId = trainee?.id || '';
  const activeTraineeName = trainee?.name || '';

  useEffect(() => {
    if (!activeTraineeId || !opened) return;
    setTitle(`תזכורת עבור ${activeTraineeName}`);
    setBody(`${activeTraineeName}, עדיין לא הזנת ${breakfastSlotName} — היכנסי עכשיו`);
    setTargetScreen('meal');
    setTargetMealSlotKey(breakfastSlotKey);
    setFeedback(null);
  }, [activeTraineeId, activeTraineeName, opened, breakfastSlotKey, breakfastSlotName]);

  if (!trainee) return null;

  const androidCount = trainee.fcmTokens?.length || 0;
  const iosPwaCount = (trainee.webPushSubscriptions || []).filter(
    (s) => s.platform === 'ios-pwa'
  ).length;
  const webBrowserCount = (trainee.webPushSubscriptions || []).filter(
    (s) => s.platform !== 'ios-pwa'
  ).length;
  const deviceParts: string[] = [];
  if (androidCount > 0) deviceParts.push(`${androidCount} אנדרואיד`);
  if (iosPwaCount > 0) deviceParts.push(`${iosPwaCount} אייפון (מסך הבית)`);
  if (webBrowserCount > 0) deviceParts.push(`${webBrowserCount} דפדפן`);

  const hasDevice = androidCount + iosPwaCount + webBrowserCount > 0;
  const coachAlertsEnabled = trainee.pushPreferences?.coachMessages !== false;

  const presets = [
    {
      label: 'ארוחת בוקר חסרה',
      title: `בוקר טוב ${trainee.name}!`,
      body: `${trainee.name}, עדיין לא הזנת ${breakfastSlotName} — היכנסי עכשיו`,
      screen: 'meal' as const,
      slotId: breakfastSlotKey,
    },
    {
      label: 'תיעוד צהריים',
      title: `תזכורת צהריים — ${trainee.name}`,
      body: `${trainee.name}, אל תשכחי לתעד את ${lunchSlot?.name || 'ארוחת הצהריים'} ביומן`,
      screen: 'meal' as const,
      slotId: lunchSlotKey,
    },
    {
      label: 'מים וצעדים להיום',
      title: `בדיקת אמצע יום 💪`,
      body: `${trainee.name}, בואי נשלים יעד מים וצעדים להיום!`,
      screen: 'journal' as const,
      slotId: '',
    },
    {
      label: 'עדכון משקל והיקפים',
      title: `עדכון מדדים שבועי`,
      body: `${trainee.name}, מחכה לעדכון המשקל והצ׳ק-אין שלך באפליקציה`,
      screen: 'metrics' as const,
      slotId: '',
    },
  ];

  const handleSend = async () => {
    if (!body.trim() || sending) return;
    setSending(true);
    setFeedback(null);
    try {
      const decodedTarget =
        targetScreen === 'meal' && targetMealSlotKey
          ? decodeCombinedSlotKey(targetMealSlotKey)
          : { slotId: '', dayType: undefined };
      const cleanDayType: DayType | undefined =
        decodedTarget.dayType === 'rest' || decodedTarget.dayType === 'workout'
          ? decodedTarget.dayType
          : undefined;
      const res = await fetch('/api/push/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          traineeId: trainee.id,
          title: title.trim(),
          body: body.trim(),
          targetScreen,
          targetMealSlotId:
            targetScreen === 'meal' ? decodedTarget.slotId : undefined,
          targetDayType: targetScreen === 'meal' ? cleanDayType : undefined,
          targetDate: todayIso,
        }),
      });
      const json = (await res.json().catch(() => null)) as {
        error?: string;
        sentCount?: number;
      } | null;

      if (!res.ok) {
        setFeedback({
          ok: false,
          text: json?.error || 'שליחת הודעת הפוש נכשלה',
        });
      } else {
        setFeedback({
          ok: true,
          text: `הודעת הפוש נשלחה למכשיר של ${trainee.name}! ✓`,
        });
        onPushSent?.();
      }
    } catch {
      setFeedback({ ok: false, text: 'שגיאת תקשורת מול השרת' });
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      opened={opened}
      onClose={() => !sending && onClose()}
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Bell size={17} color="currentColor" />
          <span style={{ fontWeight: 900, fontSize: 15 }}>
            שליחת פוש אישי אל {trainee.name}
          </span>
        </div>
      }
      centered
      radius="lg"
      size="md"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 10px',
            borderRadius: 16,
            fontSize: 12,
            fontWeight: 700,
            background:
              hasDevice && coachAlertsEnabled
                ? 'var(--surface-2)'
                : 'var(--surface-2)',
            border:
              hasDevice && coachAlertsEnabled
                ? '1px solid var(--line-2)'
                : '1px solid var(--line-2)',
            color: hasDevice && coachAlertsEnabled ? 'var(--ok-text)' : 'var(--warn-text)',
          }}
        >
          {hasDevice && coachAlertsEnabled ? (
            <>
              <Smartphone size={14} />
              <span>
                מוכן לקבלת פוש: {deviceParts.join(', ')}
              </span>
            </>
          ) : (
            <>
              <AlertTriangle size={14} />
              <span>
                {!coachAlertsEnabled
                  ? 'המתאמן כיבה התראות מאמן בהגדרות הפרופיל'
                  : 'למתאמן אין עדיין מכשיר רשום להתראות (יש לאשר התראות באפליקציית האנדרואיד, בהוספה למסך הבית באייפון, או בדפדפן)'}
              </span>
            </>
          )}
        </div>

        {/* תבניות מהירות */}
        <div>
          <div
            style={{
              fontSize: 12.5,
              fontWeight: 700,
              color: 'var(--text-secondary)',
              marginBottom: 6,
            }}
          >
            תבניות מהירות למאמן (ממלא אוטומטית שם + דף יעד):
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {presets.map((p) => (
              <button
                key={p.label}
                type="button"
                onClick={() => {
                  setTitle(p.title);
                  setBody(p.body);
                  setTargetScreen(p.screen);
                  if (p.slotId) setTargetMealSlotKey(p.slotId);
                }}
                className="btn-surface"
                style={{
                  padding: '5px 9px',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>

        <TextInput
          label="כותרת ההתראה"
          value={title}
          maxLength={90}
          onChange={(e) => setTitle(e.target.value)}
        />

        <Textarea
          label="תוכן ההודעה"
          minRows={2}
          maxLength={280}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: targetScreen === 'meal' ? '1fr 1fr' : '1fr',
            gap: 8,
          }}
        >
          <Select
            label="לאיזה מסך לעבור בלחיצה?"
            value={targetScreen}
            onChange={(val) =>
              setTargetScreen(
                (val as 'meal' | 'journal' | 'metrics' | 'profile') || 'journal'
              )
            }
            data={[
              { value: 'meal', label: 'פתיחת ארוחה ספציפית היום' },
              { value: 'journal', label: 'יומן היום (ראשי)' },
              { value: 'metrics', label: 'משקל והיקפים' },
              { value: 'profile', label: 'דף הפרופיל והסטטיסטיקות' },
            ]}
          />

          {targetScreen === 'meal' && (
            <Select
              label="איזו ארוחה לפתוח?"
              value={targetMealSlotKey}
              onChange={(val) => setTargetMealSlotKey(val || firstSlotKey)}
              data={mealSlots.map((m) => ({
                value: m.optionKey,
                label: m.optionLabel,
              }))}
            />
          )}
        </div>

        {feedback && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              fontSize: 12,
              fontWeight: 700,
              color: feedback.ok ? 'var(--ok-text)' : 'var(--danger-text)',
            }}
          >
            {feedback.ok ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
            <span>{feedback.text}</span>
          </div>
        )}

        <button
          type="button"
          disabled={sending || !body.trim()}
          onClick={handleSend}
          className="btn-volt"
          style={{
            padding: '11px',
            fontSize: 13,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 6,
            cursor: 'pointer',
          }}
        >
          {sending ? (
            <Loader2 size={15} className="spot-spinner" />
          ) : (
            <Send size={15} />
          )}
          <span>{sending ? 'שולח פוש...' : 'שלח פוש אישי עכשיו'}</span>
        </button>

        {(trainee.pushHistory?.length || 0) > 0 && (
          <div
            style={{
              borderTop: '1px solid var(--line)',
              paddingTop: 10,
              marginTop: 4,
            }}
          >
            <div
              style={{
                fontSize: 12,
                fontWeight: 700,
                color: 'var(--text-secondary)',
                marginBottom: 6,
              }}
            >
              הודעות פוש אחרונות שנשלחו:
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              {(trainee.pushHistory || []).slice(0, 4).map((h) => (
                <div
                  key={h.id}
                  style={{
                    fontSize: 12,
                    background: 'var(--surface-2)',
                    padding: '6px 9px',
                    borderRadius: 16,
                    color: 'var(--text-secondary)',
                  }}
                >
                  <b style={{ color: 'var(--text-primary)' }}>{h.body}</b> •{' '}
                  {h.inboxOnly ? 'באינבוקס בלבד (אין התראות פוש) • ' : ''}
                  {new Date(h.sentAt).toLocaleString('he-IL', {
                    day: '2-digit',
                    month: '2-digit',
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
