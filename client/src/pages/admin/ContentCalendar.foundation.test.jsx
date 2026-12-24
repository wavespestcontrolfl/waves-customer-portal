// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within, act } from '@testing-library/react';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import ContentCalendar from './ContentCalendar';
const now = new Date();
const month = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`;
const day = `${month}-12`;
beforeEach(() => {
  localStorage.setItem('waves_admin_token','synthetic-token');
  vi.stubGlobal('fetch',vi.fn(async url => ({ok:true,json:async()=>String(url).includes('/calendar?') ? {calendar:[{title:'ET overnight',type:'social',scheduledDate:`${month}-13T02:00:00Z`,status:'scheduled'},{title:'Date only',type:'blog',scheduledDate:day,status:'scheduled'}]} : String(url).includes('/blog?') ? {posts:[{id:'draft-1',title:'Synthetic draft',content:'# body'}]} : {}})));
});
afterEach(() => {cleanup();vi.unstubAllGlobals();localStorage.clear();});
it('groups timestamps in Eastern time and preserves date-only entries and month navigation',async()=>{
  render(<ContentCalendar/>);
  const dateButton = await screen.findByRole('button',{name:/12, .*2 scheduled items/});
  // The phone grid has no room for titles, so the day carries its count.
  expect(within(dateButton).getByText('2')).toBeInTheDocument();
  fireEvent.click(dateButton);
  // Each item shows twice: once in the month cell, once in the selected-day
  // list. The cell prefixes the content type so it is readable without colour.
  expect(screen.getByText('ET overnight')).toBeInTheDocument();
  expect(screen.getByTitle('Social: ET overnight')).toHaveTextContent('Social · ET overnight');
  expect(screen.getByText('Date only')).toBeInTheDocument();
  expect(screen.getByTitle('Blog: Date only')).toHaveTextContent('Blog · Date only');
  fireEvent.click(screen.getByRole('button',{name:'Next month'}));
  const next = new Date(now.getFullYear(),now.getMonth()+1,1);
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith(expect.stringContaining(`start=${next.getFullYear()}-${String(next.getMonth()+1).padStart(2,'0')}-01`),expect.anything()));
});
it('validates a draft and preserves the blog schedule payload and selected date',async()=>{
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*2 scheduled items/}));
  fireEvent.click(screen.getByRole('button',{name:'Schedule blog'}));
  const dialog=screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button',{name:'Schedule',exact:true}));
  expect(within(dialog).getByRole('alert')).toHaveTextContent('Pick a draft');
  expect(fetch.mock.calls.some(([,o])=>o.method==='POST')).toBe(false);
  await screen.findByRole('option',{name:'Synthetic draft'});
  fireEvent.change(screen.getByLabelText('Draft'),{target:{value:'draft-1'}});
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(within(dialog).getByRole('button',{name:'Schedule',exact:true}));
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/admin/content/schedule-blog/draft-1',expect.objectContaining({method:'POST',body:JSON.stringify({publishAt:`${day}T09:00:00`,autoShareSocial:false})})));
  await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(screen.getByRole('status')).toHaveTextContent('Scheduled');
});
it('preserves social scheduling payload and keeps errors in the dialog',async()=>{
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*2 scheduled items/}));
  fireEvent.click(screen.getByRole('button',{name:'Schedule social'}));
  fireEvent.change(screen.getByLabelText('Title'),{target:{value:' Synthetic post '}});
  fetch.mockImplementationOnce(async()=>({ok:false,status:503}));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Schedule',exact:true}));
  expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent("Couldn't schedule: HTTP 503");
  expect(screen.getByLabelText('Title')).toHaveValue(' Synthetic post ');
  expect(fetch).toHaveBeenLastCalledWith('/api/admin/content/schedule-social',expect.objectContaining({method:'POST',body:JSON.stringify({title:'Synthetic post',description:'',link:'',scheduledFor:`${day}T09:00:00`,platforms:[]})}));
});

function calendarFetch(onCalendar) {
  return vi.fn(async url => {
    const body = String(url).includes('/calendar?') ? await onCalendar(String(url)) : {};
    if (body instanceof Error) return {ok:false,status:503};
    return {ok:true,json:async()=>body};
  });
}

it('clears the selected day on month change so Schedule social never prefills a rolled-over date',async()=>{
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date(2026,9,15,12));
  try {
    vi.stubGlobal('fetch',calendarFetch(()=>({calendar:[]})));
    render(<ContentCalendar/>);
    fireEvent.click(await screen.findByRole('button',{name:/October 31, 2026/}));
    expect(screen.getByRole('button',{name:'Schedule social'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'Next month'}));
    expect(await screen.findByRole('heading',{name:'November 2026'})).toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'Schedule social'})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'Schedule',exact:true}));
    expect(within(screen.getByRole('dialog')).getByLabelText('Date')).not.toHaveValue('2026-12-01');
  } finally {
    vi.useRealTimers();
  }
});

it('ignores a slow earlier month response that resolves after the current month loaded',async()=>{
  vi.useFakeTimers({toFake:['Date']});
  vi.setSystemTime(new Date(2026,9,15,12));
  try {
    let releaseOctober;
    vi.stubGlobal('fetch',calendarFetch(url=>url.includes('start=2026-10-01')
      ? new Promise(resolve=>{releaseOctober=resolve;})
      : {calendar:[{title:'November item',type:'social',scheduledDate:'2026-11-12',status:'scheduled'}]}));
    render(<ContentCalendar/>);
    await waitFor(()=>expect(releaseOctober).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button',{name:'Next month'}));
    await screen.findByTitle('Social: November item');
    await act(async()=>{releaseOctober({calendar:[{title:'Old October item',type:'blog',scheduledDate:'2026-11-12',status:'scheduled'},{title:'Another',type:'blog',scheduledDate:'2026-11-13',status:'scheduled'}]});});
    expect(screen.getByTitle('Social: November item')).toBeInTheDocument();
    expect(screen.queryByTitle('Blog: Old October item')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Blog: Another')).not.toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it('shows an unavailable state with retry on a failed read, and clears it once the read works',async()=>{
  let fail=true;
  vi.stubGlobal('fetch',calendarFetch(()=>fail?new Error('down'):{calendar:[]}));
  render(<ContentCalendar/>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Calendar unavailable: HTTP 503');
  fail=false;
  fireEvent.click(screen.getByRole('button',{name:'Retry'}));
  await waitFor(()=>expect(screen.queryByRole('alert')).not.toBeInTheDocument());
});

// Audit 2026-10-30 (BLOG-02, 03, 05, 11): a scheduled blog reads as the steps
// it goes through, the picker offers only drafts the scheduled run can
// publish and says when it cannot load, and a pending blog can be withdrawn.
function blogFetch({ calendar = [], posts = [], draftsFail = null, onDelete = () => ({ ok: true, body: { success: true, type: 'blog', id: 'b1', pr_number: null } }) } = {}) {
  return vi.fn(async (url, options = {}) => {
    const text = String(url);
    if (options.method === 'DELETE') {
      const r = onDelete(text);
      return { ok: r.ok, status: r.ok ? 200 : 409, json: async () => r.body };
    }
    if (text.includes('/calendar?')) return { ok: true, json: async () => ({ calendar }) };
    if (text.includes('/blog?')) {
      if (draftsFail) return { ok: false, status: 500, json: async () => ({ error: draftsFail }) };
      return { ok: true, json: async () => ({ posts }) };
    }
    return { ok: true, json: async () => ({}) };
  });
}

it('offers only drafts the scheduled run can publish and says how many it left out',async()=>{
  vi.stubGlobal('fetch',blogFetch({posts:[
    {id:'draft-1',title:'Synthetic draft',content:'# body'},
    {id:'draft-2',title:'Open preview',content:'# body',astro_status:'pr_open',astro_pr_number:4},
    {id:'draft-3',title:'Failed publish',content:'# body',astro_status:'publish_failed'},
    {id:'draft-4',title:'No body',content:null},
  ]}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:'Schedule',exact:true}));
  await screen.findByRole('option',{name:'Synthetic draft'});
  for (const hidden of ['Open preview','Failed publish','No body']) expect(screen.queryByRole('option',{name:hidden})).not.toBeInTheDocument();
  const dialog=screen.getByRole('dialog');
  expect(dialog).toHaveTextContent('3 drafts with a PR, a failed publish or no body are not listed.');
});

it('says when the draft list could not load instead of showing an empty picker',async()=>{
  vi.stubGlobal('fetch',blogFetch({draftsFail:'database unavailable'}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:'Schedule',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load drafts: database unavailable");
});

// Unschedule asks first; the yellow button in the question carries the action's name.
const confirmUnschedule = async () => fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:'Unschedule'}));

it('labels a scheduled blog by its step and withdraws a pending one after the question',async()=>{
  const calendar=[
    {id:'b1',title:'Queued blog',type:'blog',scheduledDate:day,status:'pending'},
    {id:'b2',title:'Preview blog',type:'blog',scheduledDate:day,status:'pending_review',astroStatus:'pr_open'},
    {id:'b3',title:'Live blog',type:'blog',scheduledDate:day,status:'pending_review',astroStatus:'live'},
    {id:'b4',title:'Parked blog',type:'blog',scheduledDate:day,status:'failed'},
  ];
  vi.stubGlobal('fetch',blogFetch({calendar}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*4 scheduled items/}));
  expect(screen.getAllByText('Awaiting approval').length).toBeGreaterThan(0);
  expect(screen.getAllByText('Live, sharing to social').length).toBeGreaterThan(0);
  // a run that has not started, or one parked as failed, can be withdrawn
  const unschedule=screen.getAllByRole('button',{name:'Unschedule'});
  expect(unschedule).toHaveLength(2);
  const calendarReads=fetch.mock.calls.filter(([u])=>String(u).includes('/calendar?')).length;
  fireEvent.click(unschedule[0]);
  // Cancel leaves the post scheduled.
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button',{name:'Cancel'}));
  await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(fetch.mock.calls.some(([,o])=>o?.method==='DELETE')).toBe(false);
  fireEvent.click(unschedule[0]);
  await confirmUnschedule();
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/admin/content/schedule/b1',expect.objectContaining({method:'DELETE'})));
  expect(await screen.findByRole('status')).toHaveTextContent('Unscheduled');
  await waitFor(()=>expect(fetch.mock.calls.filter(([u])=>String(u).includes('/calendar?')).length).toBeGreaterThan(calendarReads));
});

it('shows the server reason when the run already started',async()=>{
  vi.stubGlobal('fetch',blogFetch({
    calendar:[{id:'b1',title:'Queued blog',type:'blog',scheduledDate:day,status:'pending'}],
    onDelete:()=>({ok:false,body:{error:'Publishing already started for this post, so it can no longer be unscheduled.'}}),
  }));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*1 scheduled items/}));
  fireEvent.click(screen.getByRole('button',{name:'Unschedule'}));
  await confirmUnschedule();
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't unschedule: Publishing already started for this post");
});

// SOC-01: Schedule social can pick a saved Social Studio draft; the draft id
// and time go to the server, and a scheduled social row can be withdrawn.
function socialFetch({ drafts = [], draftsFail = null, calendar = [] } = {}) {
  return vi.fn(async (url, options = {}) => {
    const text = String(url);
    if (options.method === 'DELETE') return { ok: true, json: async () => ({ success: true, type: 'social', id: 's1' }) };
    if (text.includes('/calendar?')) return { ok: true, json: async () => ({ calendar }) };
    if (text.includes('/social-drafts')) {
      if (draftsFail) return { ok: false, status: 500, json: async () => ({ error: draftsFail }) };
      return { ok: true, json: async () => ({ drafts }) };
    }
    return { ok: true, json: async () => ({}) };
  });
}

it('lists saved drafts in Schedule social and submits the draft id and time',async()=>{
  vi.stubGlobal('fetch',socialFetch({drafts:[{id:'sd-1',title:'Synthetic campaign',channels:['facebook','gbp']}]}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*0 scheduled items/}));
  fireEvent.click(screen.getByRole('button',{name:'Schedule social'}));
  await screen.findByRole('option',{name:'Synthetic campaign (Facebook, Google Business)'});
  fireEvent.change(screen.getByLabelText('Saved draft'),{target:{value:'sd-1'}});
  // a picked draft supplies its own title, so the typed-title field goes away
  expect(screen.queryByLabelText('Title')).not.toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button',{name:'Schedule',exact:true}));
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/admin/content/schedule-social',expect.objectContaining({method:'POST',body:JSON.stringify({postId:'sd-1',scheduledFor:`${day}T09:00:00`})})));
  await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});

it('says when saved drafts could not load and still lets a typed post through',async()=>{
  vi.stubGlobal('fetch',socialFetch({draftsFail:'database unavailable'}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*0 scheduled items/}));
  fireEvent.click(screen.getByRole('button',{name:'Schedule social'}));
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load saved drafts: database unavailable");
  expect(screen.getByLabelText('Title')).toBeInTheDocument();
});

it('offers Unschedule on a social post held by a dry run (nothing has posted)',async()=>{
  vi.stubGlobal('fetch',socialFetch({calendar:[
    {id:'s3',title:'Dry-run social',type:'social',scheduledDate:day,status:'dry_run',platforms:['facebook','gbp']},
  ]}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*1 scheduled item/}));
  // Channels and state read as words, once: never the stored keys.
  expect(screen.getByText('Dry-run social').parentElement).toHaveTextContent('Facebook, Google Business · Dry run');
  fireEvent.click(screen.getByRole('button',{name:'Unschedule'}));
  await confirmUnschedule();
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/admin/content/schedule/s3',expect.objectContaining({method:'DELETE'})));
});

it('a failed run and a social post its check rejected both read red; a waiting one does not',async()=>{
  vi.stubGlobal('fetch',socialFetch({calendar:[
    {id:'s7',title:'Rejected social',type:'social',scheduledDate:day,status:'compliance_rejected'},
    {id:'s8',title:'Failed social',type:'social',scheduledDate:day,status:'failed'},
    {id:'s9',title:'Waiting social',type:'social',scheduledDate:day,status:'pending'},
  ]}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*3 scheduled items/}));
  const state=title=>screen.getByText(title).parentElement.querySelector('span');
  expect(state('Rejected social')).toHaveTextContent('Compliance rejected');
  expect(state('Rejected social')).toHaveClass('text-alert-fg');
  expect(state('Failed social')).toHaveClass('text-alert-fg');
  expect(state('Waiting social')).not.toHaveClass('text-alert-fg');
});

it('offers Unschedule on a social post that waits for its time, not on a published one',async()=>{
  vi.stubGlobal('fetch',socialFetch({calendar:[
    {id:'s1',title:'Waiting social',type:'social',scheduledDate:day,status:'pending'},
    {id:'s2',title:'Done social',type:'social',scheduledDate:day,status:'published'},
  ]}));
  render(<ContentCalendar/>);
  fireEvent.click(await screen.findByRole('button',{name:/12, .*2 scheduled items/}));
  // A waiting post reads the way a waiting blog does.
  expect(screen.getByText('Waiting social').parentElement).toHaveTextContent('Social · Scheduled');
  const unschedule=screen.getAllByRole('button',{name:'Unschedule'});
  expect(unschedule).toHaveLength(1);
  fireEvent.click(unschedule[0]);
  await confirmUnschedule();
  await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/admin/content/schedule/s1',expect.objectContaining({method:'DELETE'})));
});
