'use client';

import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Search, X } from 'lucide-react';
import { ADMIN_PAGE_SIZE, pageCount } from '@/lib/adminListShared';

/** Search box for the admin catalog cards: runs the search on Enter / the button, "X" clears it. */
export function AdminSearchBox({
  applied,
  placeholder,
  disabled,
  onSearch,
}: {
  applied: string;
  placeholder: string;
  disabled?: boolean;
  onSearch: (term: string) => void;
}) {
  const [text, setText] = useState(applied);
  useEffect(() => setText(applied), [applied]);
  const submit = () => onSearch(text.trim());
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
    >
      <input
        type="search"
        value={text}
        maxLength={60}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        aria-label={placeholder}
        style={{ flex: '1 1 220px', minWidth: 0, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--card)', color: 'var(--text-primary)', fontSize: 12.5 }}
      />
      <button type="submit" className="btn-surface" disabled={disabled} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 12px', fontSize: 11.5, fontWeight: 800 }}>
        <Search size={12} /> חפש
      </button>
      {applied && (
        <button
          type="button"
          className="btn-surface"
          disabled={disabled}
          onClick={() => {
            setText('');
            onSearch('');
          }}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 5, padding: '6px 10px', fontSize: 11.5, fontWeight: 700 }}
        >
          <X size={12} /> נקה חיפוש
        </button>
      )}
    </form>
  );
}

/** Previous / next with "page X of Y" (page is 0-based). Hidden when everything fits on one page. */
export function AdminPager({
  page,
  total,
  loading,
  pageSize = ADMIN_PAGE_SIZE,
  onPage,
}: {
  page: number;
  total: number;
  loading?: boolean;
  pageSize?: number;
  onPage: (page: number) => void;
}) {
  const pages = pageCount(total, pageSize);
  if (total <= pageSize) return total > 0 ? <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{total} תוצאות</div> : null;
  const from = page * pageSize + 1;
  const to = Math.min(total, (page + 1) * pageSize);
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap', fontSize: 12 }}>
      <button type="button" className="btn-surface" disabled={loading || page <= 0} onClick={() => onPage(page - 1)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '5px 10px', fontSize: 11.5, fontWeight: 700 }}>
        <ChevronRight size={12} /> הקודם
      </button>
      <span style={{ color: 'var(--text-muted)' }}>
        עמוד {page + 1} מתוך {pages} · {from}–{to} מתוך {total}
      </span>
      <button type="button" className="btn-surface" disabled={loading || page >= pages - 1} onClick={() => onPage(page + 1)} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '5px 10px', fontSize: 11.5, fontWeight: 700 }}>
        הבא <ChevronLeft size={12} />
      </button>
    </div>
  );
}
