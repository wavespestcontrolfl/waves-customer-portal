// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import NewsletterPage from './NewsletterPage';
vi.mock('./EmailAutomationsPanelV2', () => ({default:()=> <div>Automation companion</div>}));
const response = body => ({ok:true,json:async()=>body});
function fixture(url, options={}) {
 const route = String(url).split('?')[0];
 if(route.endsWith('/auth/me'))return {email:'operator@example.invalid'};
 if(route.endsWith('/subscribers'))return {subscribers:[],counts:{active:3},total:3};
 if(route.endsWith('/sends'))return {sends:[],counts:{sent:0}};
 return {};
}
beforeEach(()=>{localStorage.setItem('waves_admin_token','synthetic-token');vi.stubGlobal('fetch',vi.fn(async(url,options)=>response(fixture(url,options))));Element.prototype.scrollIntoView=vi.fn();});
afterEach(()=>{cleanup();vi.unstubAllGlobals();localStorage.clear();});
// Manual newsletter tools were removed (owner 2026-10-30): the weekly issue
// is drafted by the Wednesday autopilot and sent through the proof flow.
const REMOVED_ROUTES=[/\/calendar/,/\/tags$/,/\/quizzes$/,/\/latest-autopilot/,/\/segment-preview$/,/\/draft-ai$/,/\/digest-plan$/,/\/preview$/,/\/validate$/,/\/approved-ids$/,/\/test$/,/\/schedule$/,/\/send$/];
const requestedPaths=()=>fetch.mock.calls.map(([url,options])=>({path:String(url).split('?')[0],method:options?.method||'GET'}));
const removedRequests=()=>requestedPaths().filter(({path,method})=>REMOVED_ROUTES.some(re=>re.test(path))||(method==='POST'&&path.endsWith('/sends'))||(method==='PATCH'&&/\/sends\/[^/]+$/.test(path)));
const draftRow={id:'draft-1',subject:'Synthetic draft issue',status:'draft',recipient_count:0,delivered_count:0};
const correctableRow={id:'sent-1',subject:'Synthetic sent issue',status:'sent',correctable:true,recipient_count:10,delivered_count:8,sent_at:'2035-01-01T15:00:00.000Z'};
const withSends=sends=>{const original=fetch.getMockImplementation();fetch.mockImplementation(async(url,options)=>String(url).split('?')[0].endsWith('/sends')?response({sends,counts:{sent:1,draft:1}}):original(url,options));};
it.each([
 '?tab=compose',
 '?tab=compose&draftId=draft-1',
 '?tab=compose&autopilotType=reengagement&draftId=draft-1',
 '?tab=calendar',
])('opens History for the retired link %s and calls no removed route',async(query)=>{
 withSends([draftRow]);
 render(<MemoryRouter initialEntries={[`/admin/newsletter${query}`]}><NewsletterPage/></MemoryRouter>);
 expect(await screen.findByText('Synthetic draft issue')).toBeInTheDocument();
 expect(screen.getByRole('button',{name:/^History/})).toBeInTheDocument();
 expect(removedRequests()).toEqual([]);
});
it('renders no Compose, Calendar, New Campaign, Draft, Edit or Correct copy control',async()=>{
 withSends([draftRow,correctableRow]);
 const original=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options)=>String(url).includes('/events')?response({events:[{id:'event-1',title:'Synthetic event',startAt:'2035-01-02T15:00:00.000Z',adminStatus:'pending'}],counts:{pending:1}}):original(url,options));
 const banned=/compose|calendar|new campaign|draft newsletter|^edit$|correct copy|open composer/i;
 const view=render(<MemoryRouter initialEntries={['/admin/newsletter']}><NewsletterPage/></MemoryRouter>);
 const bannedButtons=()=>screen.queryAllByRole('button').filter(b=>banned.test(`${b.textContent} ${b.getAttribute('aria-label')||''} ${b.getAttribute('title')||''}`.trim()));
 await screen.findByText('Synthetic draft issue');
 expect(bannedButtons()).toEqual([]);
 const nav=within(screen.getByRole('navigation',{name:'Newsletter section'}));
 expect(nav.getAllByRole('button').map(b=>b.textContent)).toEqual(['History','Subscribers','Events','Automations','Dashboard']);
 fireEvent.click(nav.getByRole('button',{name:/^History/}));
 await screen.findByText('Synthetic draft issue');
 expect(bannedButtons()).toEqual([]);
 expect(screen.getByRole('button',{name:'Delete'})).toBeInTheDocument();
 expect(screen.getByRole('button',{name:'Resume'})).toBeInTheDocument();
 fireEvent.click(nav.getByRole('button',{name:'Events'}));
 expect((await screen.findAllByText('Synthetic event')).length).toBeGreaterThan(0);
 expect(bannedButtons()).toEqual([]);
 expect(view.container).not.toHaveTextContent(/Open composer|Compose manually/i);
 expect(removedRequests()).toEqual([]);
});
it('an empty history leaves its card out, with no sentence and no failure line',async()=>{
 render(<MemoryRouter initialEntries={['/admin/newsletter?tab=history']}><NewsletterPage/></MemoryRouter>);
 await screen.findByText('Loading…');
 await waitFor(()=>expect(screen.queryByText('Loading…')).not.toBeInTheDocument());
 expect(document.querySelectorAll('.ui-card:not(:empty)')).toHaveLength(0);
 expect(screen.queryByText(/No campaigns|could not be/)).not.toBeInTheDocument();
});
// One row of four sections (owner 2026-12-19 audit): no group over them, no
// second row, and no count in a label. The page no longer reads the
// subscriber list for a number nobody acts on.
it('shows four sections in one row, with no counts and no second row',async()=>{
 withSends([correctableRow]);
 render(<MemoryRouter><NewsletterPage/></MemoryRouter>);
 await screen.findByText('Synthetic sent issue');
 expect(screen.getAllByRole('navigation').map(n=>n.getAttribute('aria-label'))).toEqual(['Newsletter section']);
 const nav=within(screen.getByRole('navigation',{name:'Newsletter section'}));
 expect(nav.getAllByRole('button').map(b=>b.textContent)).toEqual(['History','Subscribers','Events','Automations','Dashboard']);
 expect(requestedPaths().filter(({path})=>path.endsWith('/subscribers'))).toEqual([]);
});
it.each([
 ['','History'],
 ['?tab=subscribers','Subscribers'],
 ['?tab=events','Events'],
 ['?tab=automations','Automations'],
 ['?tab=dashboard','Dashboard'],
])('the link "%s" opens %s',async(query,section)=>{
 render(<MemoryRouter initialEntries={[`/admin/newsletter${query}`]}><NewsletterPage/></MemoryRouter>);
 const nav=within(await screen.findByRole('navigation',{name:'Newsletter section'}));
 expect(nav.getAllByRole('button').filter(b=>b.getAttribute('aria-current')==='page').map(b=>b.textContent)).toEqual([section]);
});
it('drops vanished inbox selections while keeping visible rows selected for bulk actions',async()=>{
 let events=[
  {id:'event-a',title:'Vanished event',adminStatus:'pending'},
  {id:'event-b',title:'Visible event',adminStatus:'pending'},
 ];
 const original=fetch.getMockImplementation();
 fetch.mockImplementation(async(url,options)=>String(url).includes('/events/inbox')
  ? response({events,counts:{pending:events.length}})
  : original(url,options));
 render(<MemoryRouter initialEntries={['/admin/newsletter?tab=events']}><NewsletterPage/></MemoryRouter>);
 const first=await screen.findByText('Vanished event');
 fireEvent.click(within(first.closest('li')).getByRole('switch'));
 fireEvent.click(within(screen.getByText('Visible event').closest('li')).getByRole('switch'));
 expect(screen.getByText('2 selected')).toBeInTheDocument();
 events=[events[1]];
 fireEvent(window,new Event('online'));
 await waitFor(()=>expect(screen.queryByText('Vanished event')).not.toBeInTheDocument());
 expect(screen.getByText('1 selected')).toBeInTheDocument();
 expect(within(screen.getByText('Visible event').closest('li')).getByRole('switch')).toBeChecked();
 fireEvent.click(screen.getAllByRole('button',{name:'Approve',exact:true})[0]);
 await waitFor(()=>expect(fetch).toHaveBeenCalledWith('/api/admin/newsletter/events/bulk-action',expect.objectContaining({
  method:'POST',body:JSON.stringify({action:'approve',ids:['event-b']})
 })));
});

// A queue or search change clears the ticks at once, so an action can only
// overtake a re-read of the rows already shown.
it.each(['bulk', 'merge'])('recovers inbox polling after a failed %s action cancels a read in flight', async (action) => {
 const events=[{id:'event-a',title:'First event',adminStatus:'pending'}, {id:'event-b',title:'Second event',adminStatus:'pending'}];
 let reads=0;
 let cancelledSignal;
 const original=fetch.getMockImplementation();
 fetch.mockImplementation((url,options)=>{
  if(String(url).includes('/events/inbox')){
   reads+=1;
   if(reads===2){
    cancelledSignal=options.signal;
    return new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(new DOMException('Cancelled','AbortError'))));
   }
   return Promise.resolve(response({events:reads>2?[{...events[0],title:'Refreshed event'}]:events,counts:{pending:2}}));
  }
  if(String(url).endsWith('/events/bulk-action')||String(url).endsWith('/events/merge'))return Promise.reject(new Error('Synthetic action failure'));
  return original(url,options);
 });
 render(<MemoryRouter initialEntries={['/admin/newsletter?tab=events']}><NewsletterPage/></MemoryRouter>);
 fireEvent.click(within((await screen.findByText('First event')).closest('li')).getByRole('switch'));
 fireEvent.click(within(screen.getByText('Second event').closest('li')).getByRole('switch'));
 fireEvent(window,new Event('online'));
 await waitFor(()=>expect(cancelledSignal).toBeDefined());
 fireEvent.click(action==='merge'?within(screen.getByText('2 selected').closest('div')).getByRole('button',{name:'Merge'}):within(screen.getByText('2 selected').closest('div')).getByRole('button',{name:'Approve',exact:true}));
 if(action==='bulk')await screen.findByText('0 of 2 events updated. 2 could not be updated and are still selected.');
 else {
  fireEvent.click(screen.getByRole('button',{name:'Merge events'}));
  await screen.findByText('The events were not merged. Try again.');
 }
 // The server's own failure text is not printed.
 expect(screen.queryByText(/Synthetic action failure/)).not.toBeInTheDocument();
 expect(cancelledSignal.aborted).toBe(true);
 expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
 fireEvent(window,new Event('online'));
 expect(await screen.findByText('Refreshed event')).toBeInTheDocument();
});

// Audit 2026-10-30 NEWS-04: the route takes 50 ids per request; the inbox
// once reported a 100-event selection as updated after only 50 were.
it('sends a large selection in batches, reports the server count and keeps unprocessed events selected', async () => {
 const events=Array.from({length:60},(_,i)=>({id:`event-${i}`,title:`Batch event ${i}`,adminStatus:'pending'}));
 const batches=[];
 const original=fetch.getMockImplementation();
 fetch.mockImplementation((url,options)=>{
  if(String(url).includes('/events/inbox'))return Promise.resolve(response({events,counts:{pending:60}}));
  if(String(url).endsWith('/events/bulk-action')){
   const {ids}=JSON.parse(options.body);batches.push(ids);
   const updatedIds=ids.filter(id=>id!=='event-59');
   return Promise.resolve(response({success:true,updated:updatedIds.length,updatedIds}));
  }
  return original(url,options);
 });
 render(<MemoryRouter initialEntries={['/admin/newsletter?tab=events']}><NewsletterPage/></MemoryRouter>);
 await screen.findByText('Batch event 0');
 fireEvent.click(screen.getByRole('switch',{name:'Select all'}));
 fireEvent.click(within(screen.getByText('60 selected').closest('div')).getByRole('button',{name:'Approve',exact:true}));
 expect(await screen.findByText('59 of 60 events updated. 1 could not be updated and is still selected.')).toBeInTheDocument();
 expect(batches.map(ids=>ids.length)).toEqual([50,10]);
 expect(screen.getByText('1 selected')).toBeInTheDocument();
 expect(within(screen.getByText('Batch event 59').closest('li')).getByRole('switch')).toBeChecked();
}, 20_000); // 60 rendered rows: generous under a loaded CI runner

it('refuses a merge larger than one request before the confirm', async () => {
 const events=Array.from({length:52},(_,i)=>({id:`dup-${i}`,title:`Duplicate ${i}`,adminStatus:'pending'}));
 const original=fetch.getMockImplementation();
 fetch.mockImplementation((url,options)=>{
  if(String(url).includes('/events/inbox'))return Promise.resolve(response({events,counts:{pending:52}}));
  return original(url,options);
 });
 render(<MemoryRouter initialEntries={['/admin/newsletter?tab=events']}><NewsletterPage/></MemoryRouter>);
 await screen.findByText('Duplicate 0');
 fireEvent.click(screen.getByRole('switch',{name:'Select all'}));
 fireEvent.click(within(screen.getByText('52 selected').closest('div')).getByRole('button',{name:'Merge'}));
 expect(await screen.findByText('Merge up to 51 events at a time. 52 are selected.')).toBeInTheDocument();
 expect(screen.queryByRole('dialog')).toBeNull();
 expect(fetch.mock.calls.some(([url])=>String(url).endsWith('/events/merge'))).toBe(false);
}, 20_000); // 52 rendered rows: generous under a loaded CI runner
