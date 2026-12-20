import { Search } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import DocumentEditor from './DocumentEditor';
import DocumentReader from './DocumentReader';
import OnboardingStatus from './OnboardingStatus';
import PolicyValuesEditor from './PolicyValuesEditor';
import { box, row, D, inputStyle, buttonStyle, primaryStyle, Field, request, reviewLabel } from './common';

const emptyDraft = () => ({ key: '', kind: 'procedure', access: 'staff', source: { title: '', body: '## Purpose {#purpose}\nWrite the procedure here.', metadata: { owner_role: null, review_on: null, citations: [], fields: [] } } });
const compactBox = { ...box, padding: '14px 16px' };
const compactFieldStyle = { display: 'grid', gap: 4, fontSize: 14, minWidth: 0 };

// The office mounts with manage even while the profile is loading. Keep its
// existing layout independent of which controls the profile can access.
const officeStyle = (_, style) => ({ style });
const fieldStyle = className => ({ className });

function DocumentFilters({ appearance, search, onSearch, kind, onKind, at, onAt, canManage }) {
  const [showHistory, setShowHistory] = useState(false);
  return (
    <div {...appearance('tf-card tf-card-main', { ...compactBox, display: 'grid', gap: 10 })}>
      <div {...appearance('tf-docs-filter-grid', { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))', gap: 10 })}>
        {appearance === officeStyle ? (
          <span className="relative block min-w-0 self-end">
            <Search aria-hidden size={18} strokeWidth={1.8} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-tertiary" />
            <input type="search" aria-label="Search documents" enterKeyHint="search" style={{ ...inputStyle, paddingLeft: 40, fontSize: 16 }} value={search} onChange={e => onSearch(e.target.value)} />
          </span>
        ) : (
          <label style={compactFieldStyle}>
            <span {...appearance('tf-docs-label', { fontWeight: 600, color: D.accent })}>Search documents</span>
            <input type="search" {...appearance('tf-input', inputStyle)} value={search} onChange={e => onSearch(e.target.value)} placeholder="PTO, vehicle release, complaints…" />
          </label>
        )}
        <label style={compactFieldStyle}>
          <span {...appearance('tf-docs-label', { fontWeight: 600, color: D.accent })}>Document type</span>
          <select {...appearance('tf-input', inputStyle)} value={kind} onChange={e => onKind(e.target.value)}>
            <option value="all">All types</option>
            <option value="policy">Policies</option>
            <option value="procedure">Procedures / SOPs</option>
            <option value="form">Forms / records</option>
          </select>
        </label>
      </div>
      {canManage && (
        <div style={{ display: 'grid', gap: 8 }}>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <button type="button" style={{ ...buttonStyle, padding: '6px 12px', minHeight: 44, fontSize: 14 }} aria-expanded={showHistory} onClick={() => setShowHistory(v => !v)}>
              {showHistory ? 'Hide history filter' : at ? 'History filter (active)' : 'History filter'}
            </button>
            {at && (
              <button type="button" style={{ ...buttonStyle, padding: '6px 12px', minHeight: 44, fontSize: 14 }} onClick={() => onAt('')}>
                Clear date
              </button>
            )}
          </div>
          {showHistory && (
            <label style={compactFieldStyle}>
              <span style={{ fontWeight: 600, color: D.accent }}>In force at (Eastern, optional)</span>
              <input type="datetime-local" style={inputStyle} value={at} onChange={e => onAt(e.target.value)} />
            </label>
          )}
        </div>
      )}
    </div>
  );
}

function DocumentList({ items, kind, canManage, appearance, select }) {
  if (!items) return <p {...appearance('tf-muted')}>Loading documents…</p>;
  const visible = items.filter(item => kind === 'all' || item.staff_kind === kind);
  return (
    <div style={{ display: 'grid', gap: 12 }}>
      {!visible.length && <p {...appearance('tf-card tf-card-main tf-muted', box)}>{canManage ? 'No matching documents. Start a reviewed draft or create a document above.' : 'No issued documents are available for this view.'}</p>}
      {visible.map(item => (
        <button key={item.id} data-issued={Boolean(item.issued)}
          {...appearance('tf-card tf-card-main tf-docs-row', { ...box, borderLeft: `4px solid ${item.issued ? D.accent : D.gold}`, cursor: 'pointer', textAlign: 'left', width: '100%', color: D.text, fontSize: 14 })}
          onClick={() => select(item.id, item.version_id)}>
          <div style={{ ...row, justifyContent: 'space-between' }}>
            <strong {...appearance('tf-docs-row-title', { fontSize: 18, color: D.accent })}>{item.title}</strong>
            <span {...appearance('tf-tag tf-docs-badge', { textTransform: 'capitalize', fontWeight: 600, color: item.issued ? D.accent : '#92400E', background: item.issued ? D.bg : D.warm, padding: '3px 10px', borderRadius: 999, border: `1px solid ${item.issued ? D.border : D.gold}` })}>
              {item.staff_kind} · v{item.version_number} · {item.issued ? 'Issued' : 'Draft'}{item.staff_access === 'admin' ? ' · Admin only' : ''}{item.onboarding_required ? ' · Required at onboarding' : ''}
            </span>
          </div>
          <div {...appearance('tf-muted tf-docs-meta', { marginTop: 8, color: D.muted })}>Owner role: {item.owner_role || 'Unassigned'} · <span>Review: {reviewLabel(item.review_on)}</span></div>
        </button>
      ))}
    </div>
  );
}

export default function StaffDocumentLibrary({ manage = false }) {
  const [params, setParams] = useSearchParams();
  const selected = params.get('document'); const selectedVersion = params.get('version');
  const [items, setItems] = useState(null);
  const [detail, setDetail] = useState(null);
  const [profile, setProfile] = useState(null);
  const [starters, setStarters] = useState([]);
  const [search, setSearch] = useState('');
  const [at, setAt] = useState('');
  const [kind, setKind] = useState('all');
  const [editing, setEditing] = useState(null);
  const [policyEditor, setPolicyEditor] = useState(false);
  const [errors, setErrors] = useState({});
  const setRequestError = (scope, message) => setErrors(previous => ({ ...previous, [scope]: message }));
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const [profileReload, setProfileReload] = useState(0);
  const [startersReload, setStartersReload] = useState(0);
  const appearance = manage ? officeStyle : fieldStyle;
  const canManage = manage && profile?.can_manage;

  useEffect(() => {
    const controller = new AbortController();
    request('/people', undefined, controller.signal).then(result => { setProfile(result); setRequestError('profile', ''); }).catch(failure => { if (failure.name !== 'AbortError') setRequestError('profile', failure.message); });
    return () => controller.abort();
  }, [profileReload]);
  useEffect(() => {
    if (!canManage) return undefined;
    const controller = new AbortController();
    request('/starters', undefined, controller.signal).then(result => { setStarters(result.starters); setRequestError('starters', ''); }).catch(failure => { if (failure.name !== 'AbortError') setRequestError('starters', failure.message); });
    return () => controller.abort();
  }, [canManage, startersReload]);
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const query = new URLSearchParams({ search }); if (at) query.set('at', at);
      request(`/?${query}`, undefined, controller.signal).then(result => { setItems(result.documents); setRequestError('list', ''); }).catch(failure => { if (failure.name !== 'AbortError') setRequestError('list', failure.message); });
    }, 200);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [search, at, reload]);
  useEffect(() => {
    setDetail(current => current?.document.id === selected && (!selectedVersion || current.version.id === selectedVersion) ? current : null);
    if (!selected) return undefined;
    const controller = new AbortController();
    const query = new URLSearchParams(); if (selectedVersion) query.set('version', selectedVersion); if (at) query.set('at', at);
    request(`/${encodeURIComponent(selected)}?${query}`, undefined, controller.signal).then(result => { setDetail(result); setRequestError('detail', ''); }).catch(failure => { if (failure.name !== 'AbortError') setRequestError('detail', failure.message); });
    return () => controller.abort();
  }, [selected, selectedVersion, at, reload]);
  function select(id, version) {
    const next = new URLSearchParams(params);
    if (id) next.set('document', id); else next.delete('document');
    if (version) next.set('version', version); else next.delete('version');
    setParams(next); setEditing(null); setPolicyEditor(false); setMessage(''); setRequestError('detail', '');
  }
  function saved(text) { setMessage(text); setReload(value => value + 1); }
  function editCurrent() {
    const latest = detail.versions[0];
    if (latest && detail.version.id !== latest.id) {
      setMessage(`Switch to the latest version (v${latest.number}) before creating a new revision.`);
      return;
    }
    setMessage('');
    setEditing({ id: detail.document.id, base_version_id: latest.id, kind: detail.document.staff_kind,
      source: { title: detail.version.title, body: detail.version.body, metadata: detail.version.staff_metadata } });
  }
  return <div style={{ color: D.text, fontSize: 14, fontFamily: manage ? 'Inter, sans-serif' : 'inherit', lineHeight: 1.6, display: 'grid', gap: 12, minWidth: 0 }} data-testid="staff-document-library">
    <section {...appearance('tf-docs-head', { ...compactBox, borderLeft: `4px solid ${D.blue}` })}>
      <div style={{ ...row, justifyContent: 'space-between' }}><h2 {...appearance('tf-docs-title', { fontSize: 20, margin: 0, color: D.accent })}>Staff documents</h2>{canManage && <div style={row}><button style={buttonStyle} onClick={() => { setPolicyEditor(true); setEditing(null); setMessage(''); }}>Shared policy values</button><button style={primaryStyle} onClick={() => { setEditing(emptyDraft()); setPolicyEditor(false); setMessage(''); }}>New document</button></div>}</div>
      {message && <p role="status" {...appearance('tf-alert tf-signoff-ok', { padding: '10px 12px', background: D.successBg, border: `1px solid ${D.successBorder}`, color: D.successText, borderRadius: 6 })}>{message}</p>}
      {Object.entries(errors).filter(([, errText]) => errText).map(([scope, errText]) => <div key={scope} {...appearance('tf-alert tf-error tf-docs-error', { ...row, marginTop: 8, padding: '10px 12px', background: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', borderRadius: 6 })}><p role="alert" style={{ margin: 0, flex: 1 }}>{errText}</p><button type="button" {...appearance('tf-button', buttonStyle)} onClick={() => { setRequestError(scope, ''); if (scope === 'profile') setProfileReload(v => v + 1); else if (scope === 'starters') setStartersReload(v => v + 1); else setReload(v => v + 1); }}>Retry</button></div>)}
      {canManage && <Field label="Start from a reviewed draft"><select style={{ ...inputStyle, marginTop: 8 }} value="" onChange={e => { const starter = starters.find(item => item.key === e.target.value); if (starter) { setEditing(structuredClone(starter)); setPolicyEditor(false); setMessage(''); } }}><option value="">Choose a draft…</option>{starters.map(starter => <option key={starter.key} value={starter.key}>{starter.source.title}</option>)}</select></Field>}
    </section>
    {editing ? <DocumentEditor key={`${editing.id || editing.key}-${editing.base_version_id || 'new'}`} initial={editing} onClose={() => setEditing(null)} onSaved={(id, version) => { select(id, version); saved('Draft revision saved.'); }} /> : policyEditor ? <PolicyValuesEditor onClose={() => setPolicyEditor(false)} onSaved={text => { setPolicyEditor(false); saved(text); }} /> : <>
      {selected ? <>
        <div style={{ width: 'min(100%, 816px)', margin: '0 auto' }}><button {...appearance('tf-button tf-btn-outline', { ...buttonStyle, justifySelf: 'start' })} onClick={() => select(null)}>← All staff documents</button></div>
        {errors.detail || errors.profile ? null : !detail || !profile ? <p {...appearance('tf-muted')}>Loading document…</p> : <DocumentReader key={detail.version.id} detail={detail} people={profile.people} selfId={profile.self_id} manage={canManage} onVersion={id => select(selected, id)} onEdit={editCurrent} onSaved={saved} />}
      </> : <>
        <OnboardingStatus enabled={canManage} key={reload} />
        <DocumentFilters appearance={appearance} search={search} onSearch={setSearch} kind={kind} onKind={setKind} at={at} onAt={setAt} canManage={canManage} />
        {!errors.list && <DocumentList items={items} kind={kind} canManage={canManage} appearance={appearance} select={select} />}
      </>}
    </>}
  </div>;
}
