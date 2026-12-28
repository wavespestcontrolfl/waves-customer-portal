// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateSendDialog, { EstimateSendProvider, useEstimateSend } from './EstimateSendDialog';
import { etDatetimeLocalValue } from '../../lib/timezone';
const preview = {
 id:'qa-estimate', status:'draft', editVersion:'a'.repeat(64), updatedAt:'2026-01-01T12:00:00Z',
 customerName:'QA Recipient', customerPhone:'+19415550100', customerEmail:'qa@example.invalid', address:'100 Example Court',
 previewPath:'/estimate/synthetic?adminPreview=1', messageVersion:'message-v1', groupVersions:null,
 messages:{sms:'QA, your estimate is ready: secure link',email:{subject:'Your estimate',text:'Review the saved offer.'}},
};
const json=(value,status=200)=>Promise.resolve({ok:status<400,status,json:async()=>value});
afterEach(()=>{cleanup();vi.unstubAllGlobals();localStorage.clear();});
beforeEach(()=>{localStorage.setItem('waves_admin_token','fixture');});
describe('saved estimate send confirmation',()=>{
 it('opening, reading and choosing a channel do not send; one explicit confirmation hands off once',async()=>{
  let finish; const transport=new Promise(resolve=>{finish=resolve;});
  const fetcher=vi.fn((url,opts)=>opts?.method==='POST'?transport:json(preview));vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  expect(await screen.findByText('QA Recipient')).toBeInTheDocument();
  const confirm=screen.getByRole('button',{name:'Send',exact:true});
  fireEvent.click(screen.getByRole('radio',{name:'Text message',exact:true}));
  expect(screen.getByText(preview.messages.sms)).toBeInTheDocument();
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);
  fireEvent.click(confirm);fireEvent.click(confirm);
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  expect(screen.getByRole('button',{name:'Send',exact:true})).toHaveAttribute('aria-busy','true');
  expect(confirm).toBeDisabled();
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body).toMatchObject({sendMethod:'sms',expectedEditVersion:preview.editVersion,messageVersion:preview.messageVersion});
  expect(body).not.toHaveProperty('confirmedPalmCount');
  finish({ok:true,status:200,json:async()=>({sent:true,channels:{sms:{ok:true,real:true}}})});
  expect(await screen.findByText(/\(941\) 555-0100: sent\.|qa@example\.invalid: sent\./)).toBeInTheDocument();
  expect(screen.queryByRole('button',{name:'Send',exact:true})).not.toBeInTheDocument();
 });
 it('retries a lost response with exactly the same body and attempt key',async()=>{
  let posts=0;
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method!=='POST') return json(preview);
   posts++;return posts===1?Promise.reject(new Error('Connection lost')):json({sent:true,replayed:true,channels:{sms:{ok:true,real:true}}});
  });vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('saved estimate is retained');
  fireEvent.click(screen.getByRole('button',{name:'Retry',exact:true}));
  expect(await screen.findByText(/No new message was sent/)).toBeInTheDocument();
  const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>o.body);
  expect(bodies).toHaveLength(2);expect(bodies[1]).toBe(bodies[0]);
 });
 it('blocks an editor that opened an older saved revision and reports suppression without a success claim',async()=>{
  vi.stubGlobal('fetch',vi.fn(()=>json(preview)));
  const mounted=render(<EstimateSendDialog request={{id:preview.id,expectedEditVersion:'older'}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  expect(screen.getByRole('button',{name:'Send',exact:true})).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('changed since the editor loaded');
  mounted.unmount();
  vi.stubGlobal('fetch',vi.fn((url,opts)=>opts?.method==='POST'?json({sent:false,channels:{sms:{ok:false,real:false,error:'SMS suppressed'}}},422):json(preview)));
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByText(/Text message to .*SMS suppressed/)).toBeInTheDocument();
  expect(screen.queryByText(/: sent/)).not.toBeInTheDocument();
 });
 it('a rodent quote without photos says so and still sends in the same clicks',async()=>{
  vi.stubGlobal('fetch',vi.fn((url,opts)=>opts?.method==='POST'?json({sent:true,channels:{sms:{ok:true,real:true}}}):json({...preview,needsPhotos:true})));
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  expect(await screen.findByText('No photos yet')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('radio',{name:'Text message',exact:true}));
  expect(screen.getByRole('button',{name:'Send',exact:true})).toBeEnabled();
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByText(/Text message to .*: sent/)).toBeInTheDocument();
 });
 it('a price that needs review is said once, in the box to tick, not as an error too',async()=>{
  vi.stubGlobal('fetch',vi.fn(()=>json({...preview,requiresEngineReview:true,blockReason:'Check this price first.'})));
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  expect(await screen.findAllByText(/Check this price first\./)).toHaveLength(1);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
 });
 it('a satellite palm count asks for the typed count: none or another number is refused before any send, the priced one rides the attempt',async()=>{
  const fetcher=vi.fn((url,opts)=>opts?.method==='POST'?json({sent:true,channels:{sms:{ok:true,real:true}}}):json({...preview,satellitePalmCount:14}));vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  const count=screen.getByLabelText(/Palms you counted on the aerial photo/);
  expect(count).toHaveAccessibleDescription(/Count a clump or a multi-trunk palm as one palm/);
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Type the number of palms you counted on the aerial photo.');
  fireEvent.change(count,{target:{value:'6'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('You counted 6 palms, but this quote priced 14. Rebuild the quote with 6 palms in the estimate builder, then send it.');
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);
  fireEvent.change(count,{target:{value:'14'}});
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  expect(JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body)).toMatchObject({confirmedPalmCount:14});
 });
 it('an impossible saved US phone shows the reason and leaves only the email channel selectable',async()=>{
  const reason='+11035550123 is not a valid US phone number. Fix the phone on the contact or the estimate, then send again. Nothing was sent.';
  vi.stubGlobal('fetch',vi.fn(()=>json({...preview,customerPhone:'+11035550123',smsBlockReason:reason})));
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  expect(await screen.findByText(reason)).toBeInTheDocument();
  expect(screen.getByRole('radio',{name:'Text message',exact:true})).toBeDisabled();
  expect(screen.getByRole('radio',{name:'Text message and email',exact:true})).toBeDisabled();
  expect(screen.getByRole('radio',{name:'Email',exact:true})).not.toBeDisabled();
 });
 it('unlocks channel/schedule controls and uses a fresh attempt key after a pre-dispatch 400 rejection',async()=>{
  let posts=0;
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method!=='POST') return json(preview);
   posts++;
   if(posts===1) return json({error:'SMS channel unavailable'},400);
   return json({sent:true,channels:{email:{ok:true,real:true}}});
  });vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('SMS channel unavailable');
  expect(screen.getByRole('alert')).not.toHaveTextContent('Retrying checks the same attempt');
  const emailRadio=screen.getByRole('radio',{name:'Email',exact:true});
  expect(emailRadio).not.toBeDisabled();
  fireEvent.click(emailRadio);
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByText(/\(941\) 555-0100: sent\.|qa@example\.invalid: sent\./)).toBeInTheDocument();
  const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>JSON.parse(o.body));
  expect(bodies).toHaveLength(2);
  expect(bodies[0].sendMethod).toBe('sms');
  expect(bodies[1].sendMethod).toBe('email');
  expect(bodies[1].idempotencyKey).not.toBe(bodies[0].idempotencyKey);
 });
 it('handles non-JSON 502 error bodies without throwing a JSON parse crash',async()=>{
  const fetcher=vi.fn((url,opts)=>opts?.method==='POST'
   ? Promise.resolve({ok:false,status:502,json:async()=>{throw new SyntaxError('Unexpected token <');}})
   : json(preview));
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('The saved estimate is retained. Retrying checks the same attempt.');
 });
 it('treats an unreadable JSON body on 200 OK as uncertain, preserves the attempt key, and notifies onClose',async()=>{
  let posts=0;
  const onClose=vi.fn();
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method!=='POST') return json(preview);
   posts++;
   return posts===1
    ? Promise.resolve({ok:true,status:200,json:async()=>{throw new SyntaxError('Unexpected end of JSON');}})
    : json({sent:true,replayed:true,channels:{email:{ok:true,real:true}}});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={onClose}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('unreadable send receipt');
  expect(screen.getByRole('button',{name:'Retry',exact:true})).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(onClose).toHaveBeenCalledWith({uncertain:true});
  fireEvent.click(screen.getByRole('button',{name:'Retry',exact:true}));
  expect(await screen.findByText(/No new message was sent/)).toBeInTheDocument();
  const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>o.body);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
 });
 it('restricts selectable channels when allowedChannels is passed for a failed-channel retry',async()=>{
  vi.stubGlobal('fetch',vi.fn(()=>json(preview)));
  render(<EstimateSendDialog request={{id:preview.id,allowedChannels:['email']}} onClose={vi.fn()}/>);
  expect(await screen.findByText('QA Recipient')).toBeInTheDocument();
  expect(screen.getByRole('radio',{name:'Text message',exact:true})).toBeDisabled();
  expect(screen.getByRole('radio',{name:'Text message and email',exact:true})).toBeDisabled();
  expect(screen.getByRole('radio',{name:'Email',exact:true})).not.toBeDisabled();
 });
 it('shows an error instead of an empty preview when send-preview returns unreadable JSON on 200',async()=>{
  vi.stubGlobal('fetch',vi.fn(()=>Promise.resolve({ok:true,status:200,json:async()=>{throw new SyntaxError('Unexpected token <');}})));
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  expect(await screen.findByRole('alert')).toHaveTextContent('unreadable estimate preview');
  expect(screen.queryByText('Unnamed recipient')).not.toBeInTheDocument();
 });
 it('preserves the attempt key when a retry receives 409 and allows scheduled receipt checks after the chosen time passes',async()=>{
  vi.useFakeTimers({shouldAdvanceTime:true});
  vi.setSystemTime(new Date('2026-06-01T14:00:00Z'));
  try{
   let posts=0;
   const fetcher=vi.fn((url,opts)=>{
    if(opts?.method!=='POST') return json(preview);
    posts++;
    if(posts===1) return Promise.reject(new Error('Lost response'));
    if(posts===2) return json({error:'Delivery claim still active'},409);
    return json({sent:true,replayed:true,scheduled:true,scheduledAt:'2026-06-01T14:05:00Z',channels:{}});
   });
   vi.stubGlobal('fetch',fetcher);
   render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
   fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
   fireEvent.change(screen.getByLabelText('Send later in Eastern time'),{target:{value:'2026-06-01T10:05'}});
   fireEvent.click(screen.getByRole('button',{name:'Schedule',exact:true}));
   expect(await screen.findByRole('alert')).toHaveTextContent('Lost response');

   vi.setSystemTime(new Date('2026-06-01T14:10:00Z'));
   fireEvent.click(screen.getByRole('button',{name:'Retry',exact:true}));
   expect(await screen.findByRole('alert')).toHaveTextContent('Delivery claim still active');
   expect(screen.getByRole('button',{name:'Retry',exact:true})).toBeInTheDocument();

   fireEvent.click(screen.getByRole('button',{name:'Retry',exact:true}));
   expect(await screen.findByText(/No new message was sent/)).toBeInTheDocument();
   const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>o.body);
   expect(bodies).toHaveLength(3);
   expect(bodies[1]).toBe(bodies[0]);
   expect(bodies[2]).toBe(bodies[0]);
  }finally{
   vi.useRealTimers();
  }
 });
 it('shows CC only when email is selected, sends normalized ccEmails, and renders CC in immediate and scheduled outcomes',async()=>{
  vi.useFakeTimers({shouldAdvanceTime:true});
  vi.setSystemTime(new Date('2026-06-01T14:00:00Z'));
  try{
   const fetcher=vi.fn((url,opts)=>{
    if(opts?.method!=='POST') return json(preview);
    const body=JSON.parse(opts.body);
    if(body.scheduledAt) return json({sent:true,scheduled:true,scheduledAt:body.scheduledAt,ccEmails:body.ccEmails});
    return json({sent:true,channels:{email:{ok:true,real:true,cc:body.ccEmails}}});
   });
   vi.stubGlobal('fetch',fetcher);

   const first=render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
   fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
   expect(screen.queryByLabelText('CC')).not.toBeInTheDocument();

   fireEvent.click(screen.getByRole('radio',{name:'Email',exact:true}));
   const ccField=screen.getByLabelText('CC');
   fireEvent.change(ccField,{target:{value:' Boss@Example.com , second@example.com, boss@example.com '}});
   fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
   expect(await screen.findByText(/qa@example\.invalid \(CC: boss@example\.com, second@example\.com\): sent/)).toBeInTheDocument();
   const body1=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
   expect(body1.ccEmails).toEqual(['boss@example.com','second@example.com']);
   first.unmount();

   render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
   fireEvent.click(await screen.findByRole('radio',{name:'Text message and email',exact:true}));
   fireEvent.change(screen.getByLabelText('CC'),{target:{value:'team@example.com'}});
   fireEvent.change(screen.getByLabelText('Send later in Eastern time'),{target:{value:'2026-06-01T10:05'}});
   fireEvent.click(screen.getByRole('button',{name:'Schedule',exact:true}));
   expect(await screen.findByText(/\(CC: team@example\.com\)\. Not sent yet\./)).toBeInTheDocument();
  }finally{
   vi.useRealTimers();
  }
 });
 it('blocks invalid, duplicate-primary, and >5 CC addresses, omits CC if switched to SMS, and unlocks on pre-dispatch 400',async()=>{
  let posts=0;
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method!=='POST') return json(preview);
   posts++;
   if(posts===1) return json({error:'Invalid CC rejected by server'},400);
   return json({sent:true,channels:{email:{ok:true,real:true,cc:['fixed@example.com']}}});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  const ccField=screen.getByLabelText('CC');

  fireEvent.change(ccField,{target:{value:'bad-email'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('valid CC email addresses');

  fireEvent.change(ccField,{target:{value:'QA@example.invalid'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent("Remove the customer's email from CC");

  fireEvent.change(ccField,{target:{value:'a@x.com,b@x.com,c@x.com,d@x.com,e@x.com,f@x.com'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('up to 5 email addresses');

  // Switching to Text message omits invalid/stale CC input cleanly.
  fireEvent.click(screen.getByRole('radio',{name:'Text message',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const firstBody=JSON.parse(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')[0][1].body);
  expect(firstBody.sendMethod).toBe('sms');
  expect(firstBody).not.toHaveProperty('ccEmails');

  // After 400 unlock, user can switch back to Email, fix CC, and send with a fresh idempotencyKey.
  expect(await screen.findByRole('alert')).toHaveTextContent('Invalid CC rejected by server');
  fireEvent.click(screen.getByRole('radio',{name:'Email',exact:true}));
  const unlockedCc=screen.getByLabelText('CC');
  expect(unlockedCc).not.toBeDisabled();
  fireEvent.change(unlockedCc,{target:{value:'fixed@example.com'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByText(/qa@example\.invalid \(CC: fixed@example\.com\)/)).toBeInTheDocument();
  const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>JSON.parse(o.body));
  expect(bodies).toHaveLength(2);
  expect(bodies[1].ccEmails).toEqual(['fixed@example.com']);
  expect(bodies[1].idempotencyKey).not.toBe(bodies[0].idempotencyKey);
 });

 it('defaults email sends to link-only, lets operator opt into attaching the PDF copy, and disables submit while refetching preview',async()=>{
  let resolveSecondPreview;
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST') return json({sent:true,channels:{email:{ok:true,real:true}}});
   if(url.includes('attachPdf=1')) return new Promise(resolve=>{resolveSecondPreview=resolve;});
   return json({...preview,canAttachPdf:true,attachPdf:false,proposalMode:false});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  const checkbox=screen.getByRole('checkbox',{name:/Attach estimate PDF copy/i});
  expect(checkbox).not.toBeChecked();

  fireEvent.click(checkbox);
  expect(screen.getByRole('button',{name:'Send',exact:true})).toBeDisabled();
  resolveSecondPreview({ok:true,status:200,json:async()=>({...preview,canAttachPdf:true,attachPdf:true,messageVersion:'message-v2'})});
  await waitFor(()=>expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled());

  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body).toMatchObject({sendMethod:'email',attachPdf:true,messageVersion:'message-v2'});
 });

 it('shows proposal PDF note instead of opt-in checkbox when proposalMode is true',async()=>{
  vi.stubGlobal('fetch',vi.fn(()=>json({...preview,canAttachPdf:false,proposalMode:true})));
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  expect(screen.queryByRole('checkbox',{name:/Attach estimate PDF copy/i})).not.toBeInTheDocument();
  expect(screen.getByText('Proposal PDF attaches automatically.')).toBeInTheDocument();
 });

 it('refreshes preview back to message-v1 when switching from PDF email to SMS and omits attachPdf',async()=>{
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST') return json({sent:true,channels:{sms:{ok:true,real:true}}});
   if(url.includes('attachPdf=1')) return json({...preview,canAttachPdf:true,attachPdf:true,messageVersion:'message-pdf-v2'});
   return json({...preview,canAttachPdf:true,attachPdf:false,messageVersion:'message-v1'});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  fireEvent.click(screen.getByRole('checkbox',{name:/Attach estimate PDF copy/i}));
  await waitFor(()=>expect(fetcher.mock.calls.some(([u])=>String(u).includes('attachPdf=1'))).toBe(true));

  fireEvent.click(screen.getByRole('radio',{name:'Text message',exact:true}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body).toMatchObject({sendMethod:'sms',messageVersion:'message-v1'});
  expect(body).not.toHaveProperty('attachPdf');
 });

 it('keeps confirm disabled when a PDF preview refresh fails and allows retrying the preview',async()=>{
  let failPdfPreview=true;
  const fetcher=vi.fn((url)=>{
   if(url.includes('attachPdf=1')){
    if(failPdfPreview) return Promise.resolve({ok:false,status:500,json:async()=>({error:'Preview refresh failed'})});
    return json({...preview,canAttachPdf:true,attachPdf:true,messageVersion:'message-pdf-retried'});
   }
   return json({...preview,canAttachPdf:true,attachPdf:false,messageVersion:'message-v1'});
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled();

  fireEvent.click(screen.getByRole('checkbox',{name:/Attach estimate PDF copy/i}));
  await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('Preview refresh failed'));
  expect(screen.getByRole('button',{name:'Send',exact:true})).toBeDisabled();

  failPdfPreview=false;
  fireEvent.click(screen.getByRole('button',{name:'Retry'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled());
 });

 it('shows suggested product label/SDS picker for email, caps at 4, and sends selected productDocs',async()=>{
  const productCatalog={
   enabled:true,
   maxDocs:4,
   products:[
    {id:'11111111-1111-4111-8111-111111111111',name:'Termidor SC',epaRegNumber:'7969-210',activeIngredient:'Fipronil',hasLabel:true,hasSds:true,suggested:true},
    {id:'22222222-2222-4222-8222-222222222222',name:'LESCO 0-0-16',epaRegNumber:null,activeIngredient:'Potash',hasLabel:true,hasSds:true,suggested:false},
    {id:'33333333-3333-4333-8333-333333333333',name:'Snapshot 2.5TG',epaRegNumber:'62719-175',activeIngredient:'Isoxaben',hasLabel:true,hasSds:false,suggested:false},
   ],
  };
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST'){
    return json({sent:true,channels:{email:{ok:true,real:true,attachedProductDocs:[{name:'Termidor SC',docType:'label'}]}}});
   }
   if(String(url).includes('/product-docs')) return json(productCatalog);
   return json(preview);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  const heading=await screen.findByRole('button',{name:/Product labels & SDS/});
  expect(screen.queryByText('Termidor SC')).not.toBeInTheDocument();
  fireEvent.click(heading);
  expect(screen.getByText('Suggested')).toBeInTheDocument();

  const search = screen.getByRole('searchbox', { name: 'Search' });
  expect(search).toHaveAttribute('placeholder', 'Search');
  fireEvent.change(search,{target:{value:'7969'}});
  expect(screen.getByText('Termidor SC')).toBeInTheDocument();
  expect(screen.queryByText('LESCO 0-0-16')).not.toBeInTheDocument();

  fireEvent.change(search,{target:{value:''}});
  fireEvent.click(screen.getByLabelText('Attach Termidor SC Label'));
  fireEvent.click(screen.getByLabelText('Attach Termidor SC SDS'));
  fireEvent.click(screen.getByLabelText('Attach LESCO 0-0-16 Label'));
  fireEvent.click(screen.getByLabelText('Attach LESCO 0-0-16 SDS'));
  expect(screen.getByText('Maximum 4 documents selected for this email.')).toBeInTheDocument();
  expect(screen.getByLabelText('Attach Snapshot 2.5TG Label')).toBeDisabled();

  fireEvent.click(screen.getByLabelText('Remove LESCO 0-0-16 (SDS)'));
  fireEvent.click(screen.getByLabelText('Attach Termidor SC SDS'));
  fireEvent.click(screen.getByLabelText('Attach LESCO 0-0-16 Label'));
  expect(screen.getAllByRole('button',{name:/^Remove /})).toHaveLength(1);

  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body.productDocs).toEqual([{productId:'11111111-1111-4111-8111-111111111111',docType:'label'}]);
  expect(await screen.findByText(/with Termidor SC LABEL/)).toBeInTheDocument();
 });

 it('hides product docs picker when gate is disabled and omits productDocs on SMS-only sends',async()=>{
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST') return json({sent:true,channels:{sms:{ok:true,real:true}}});
   if(String(url).includes('/product-docs')) return json({enabled:false,maxDocs:4,products:[]});
   return json(preview);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.some(([u])=>String(u).includes('/product-docs'))).toBe(true));
  expect(screen.queryByText(/Product labels & SDS/i)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('radio',{name:'Text message',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body).not.toHaveProperty('productDocs');
 });

 it('unlocks controls and clears selected productDocs after a pre-dispatch 403 PRODUCT_DOCS_DISABLED response',async()=>{
  let posts=0;
  const productCatalog={
   enabled:true,
   maxDocs:4,
   products:[
    {id:'11111111-1111-4111-8111-111111111111',name:'Termidor SC',epaRegNumber:'7969-210',activeIngredient:'Fipronil',hasLabel:true,hasSds:false,suggested:true},
   ],
  };
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST'){
    posts++;
    if(posts===1) return json({code:'PRODUCT_DOCS_DISABLED',error:'Product label and SDS attachments are currently disabled.'},403);
    return json({sent:true,channels:{email:{ok:true,real:true}}});
   }
   if(String(url).includes('/product-docs')) return json(productCatalog);
   return json(preview);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  fireEvent.click(await screen.findByRole('button',{name:/Product labels & SDS/}));
  expect(screen.queryByText('Suggested')).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Attach Termidor SC Label'));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Product label and SDS attachments are currently disabled.');
  expect(screen.getByRole('alert')).not.toHaveTextContent('Retrying checks the same attempt');
  expect(screen.queryByRole('button',{name:/^Remove /})).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByText(/\(941\) 555-0100: sent\.|qa@example\.invalid: sent\./)).toBeInTheDocument();
  const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>JSON.parse(o.body));
  expect(bodies).toHaveLength(2);
  expect(bodies[0].productDocs).toHaveLength(1);
  expect(bodies[1]).not.toHaveProperty('productDocs');
  expect(bodies[1].idempotencyKey).not.toBe(bodies[0].idempotencyKey);
 });

 it('offers unchecked Service Guide PDF toggle, enforces max 1 attachment with Estimate PDF, and sends attachServiceGuideKey on email',async()=>{
  const previewWithGuides={
   ...preview,
   canAttachPdf:true,
   availableServiceGuides:[
    {key:'pest_control',label:'Pest Protection'},
    {key:'lawn_care',label:'Lawn Care'},
   ],
  };
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST') return json({sent:true,channels:{email:{ok:true,real:true}}});
   return json(previewWithGuides);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));

  const estBox=screen.getByRole('checkbox',{name:/Attach estimate PDF copy/i});
  const guideBox=screen.getByRole('checkbox',{name:/Attach Service Guide PDF \(no price\)/i});
  expect(estBox).not.toBeChecked();
  expect(guideBox).not.toBeChecked();

  fireEvent.click(estBox);
  expect(estBox).toBeChecked();
  fireEvent.click(guideBox);
  expect(guideBox).toBeChecked();
  expect(estBox).not.toBeChecked();

  await waitFor(()=>expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled());
  fireEvent.change(screen.getByLabelText('Select Service Guide PDF'),{target:{value:'lawn_care'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body.attachServiceGuideKey).toBe('lawn_care');
  expect(body).not.toHaveProperty('attachPdf');
 });

 it('unlocks controls and clears attachServiceGuideKey after a pre-dispatch 403 SERVICE_GUIDE_DISABLED response',async()=>{
  let posts=0;
  const previewWithGuides={
   ...preview,
   canAttachPdf:true,
   availableServiceGuides:[{key:'pest_control',label:'Pest Protection'}],
  };
  const fetcher=vi.fn((url,opts)=>{
   if(opts?.method==='POST'){
    posts++;
    if(posts===1) return json({code:'SERVICE_GUIDE_DISABLED',error:'Service Guide PDF attachments are currently disabled.'},403);
    return json({sent:true,channels:{email:{ok:true,real:true}}});
   }
   return json(previewWithGuides);
  });
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Email',exact:true}));
  const guideBox=screen.getByRole('checkbox',{name:/Attach Pest Protection Guide PDF \(no price\)/i});
  fireEvent.click(guideBox);
  expect(guideBox).toBeChecked();
  await waitFor(()=>expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Service Guide PDF attachments are currently disabled.');
  expect(screen.getByRole('alert')).not.toHaveTextContent('Retrying checks the same attempt');
  expect(guideBox).not.toBeChecked();

  await waitFor(()=>expect(screen.getByRole('button',{name:'Send',exact:true})).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByText(/\(941\) 555-0100: sent\.|qa@example\.invalid: sent\./)).toBeInTheDocument();
  const bodies=fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>JSON.parse(o.body));
  expect(bodies).toHaveLength(2);
  expect(bodies[0].attachServiceGuideKey).toBe('pest_control');
  expect(bodies[1]).not.toHaveProperty('attachServiceGuideKey');
  expect(bodies[1].idempotencyKey).not.toBe(bodies[0].idempotencyKey);
 });

 it('lets staff edit the estimate SMS, blocks removing the estimate link, and resets cleanly to default',async()=>{
  const previewWithUrl={
   ...preview,
   customerUrl:'https://portal.wavespestcontrol.com/estimate/trish-123',
   messages:{
    ...preview.messages,
    sms:'Hi Trish, your Waves estimate is ready: portal.wavespestcontrol.com/estimate/trish-123\n\nReply STOP to opt out.',
   },
  };
  const fetcher=vi.fn((url,opts)=>opts?.method==='POST'
   ? json({sent:true,channels:{sms:{ok:true,real:true}}})
   : json(previewWithUrl));
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  const smsBox=screen.getByRole('textbox',{name:'Text message'});
  expect(smsBox).toHaveValue(previewWithUrl.messages.sms);

  // Removing the estimate link blocks before any POST
  fireEvent.change(smsBox,{target:{value:'Hi Trish, sorry for the delay!\n\nReply STOP to opt out.'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Keep the estimate link in the text message');
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);

  // Removing the opt-out disclosure blocks before any POST
  fireEvent.change(smsBox,{target:{value:'Hi Trish, sorry for the delay! portal.wavespestcontrol.com/estimate/trish-123'}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  expect(await screen.findByRole('alert')).toHaveTextContent('Reply STOP to opt out.');
  expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(0);

  // Reset restores default and omits customSmsText
  fireEvent.click(screen.getByRole('button',{name:'Reset to default'}));
  expect(smsBox).toHaveValue(previewWithUrl.messages.sms);

  // Editing while keeping the link sends customSmsText
  const customBody='Hi Trish, sorry for the delay! Here is your quote: portal.wavespestcontrol.com/estimate/trish-123\n\nReply STOP to opt out.';
  fireEvent.change(smsBox,{target:{value:customBody}});
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body.customSmsText).toBe(customBody);
 });

 it('shows default-OFF Treat-Today checkbox only when eligible without scheduledAt and sends offerTreatToday when checked',async()=>{
  const previewWithOffer={
   ...preview,
   onsiteAssessmentOffer:{eligible:true,active:false,visitId:'visit-assess-1',serviceLabel:'Quarterly Pest Control',ttlMinutes:30},
  };
  const fetcher=vi.fn((url,opts)=>opts?.method==='POST'
   ? json({sent:true,channels:{sms:{ok:true,real:true}}})
   : json(previewWithOffer));
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  const box=screen.getByRole('checkbox',{name:/Offer to treat today as Visit 1/i});
  expect(box).not.toBeChecked();

  // Scheduling for later hides and clears the same-day offer checkbox
  fireEvent.change(screen.getByLabelText('Send later in Eastern time'),{target:{value:'2027-01-10T10:00'}});
  expect(screen.queryByRole('checkbox',{name:/Offer to treat today as Visit 1/i})).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Send later in Eastern time'),{target:{value:''}});

  const boxAgain=screen.getByRole('checkbox',{name:/Offer to treat today as Visit 1/i});
  expect(boxAgain).not.toBeChecked();
  fireEvent.click(boxAgain);
  expect(boxAgain).toBeChecked();

  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body.offerTreatToday).toBe(true);
 });

 describe('the channel already chosen on open',()=>{
  const opened=async(shown,request={})=>{
   vi.stubGlobal('fetch',vi.fn(()=>json({...preview,...shown})));
   render(<EstimateSendDialog request={{id:preview.id,...request}} onClose={vi.fn()}/>);
   await screen.findByText('QA Recipient');
  };
  it.each([
   ['text and email when both are on file',{},{},'Text message and email'],
   ['text alone when there is no email',{customerEmail:null},{},'Text message'],
   ['email alone when there is no phone',{customerPhone:null},{},'Email'],
   ['email alone when the phone cannot be texted',{smsBlockReason:'Not textable'},{},'Email'],
   ['only the failed channel on a retry',{},{allowedChannels:['email']},'Email'],
  ])('is %s',async(_,shown,request,label)=>{
   await opened(shown,request);
   expect(screen.getByRole('radio',{name:label,exact:true})).toBeChecked();
   expect(screen.getByRole('button',{name:'Send',exact:true})).toBeEnabled();
  });
  it('is none, with sending off, when there is no phone or email',async()=>{
   await opened({customerPhone:null,customerEmail:null});
   screen.getAllByRole('radio').forEach((radio)=>expect(radio).not.toBeChecked());
   expect(screen.getByRole('button',{name:'Send',exact:true})).toBeDisabled();
  });
 });
 describe('closing after a send',()=>{
  const both={sms:{ok:true,real:true},email:{ok:true,real:true}};
  const sendWith=async(receipt,status=200)=>{
   const onClose=vi.fn();
   vi.stubGlobal('fetch',vi.fn((url,opts)=>opts?.method==='POST'?json(receipt,status):json(preview)));
   render(<EstimateSendDialog request={{id:preview.id}} onClose={onClose}/>);
   fireEvent.click(await screen.findByRole('button',{name:'Send',exact:true}));
   return onClose;
  };
  it.each([
   ['sent on every channel',{sent:true,channels:both}],
   ['scheduled',{success:true,scheduled:true,scheduledAt:'2030-01-01T14:00:00Z'}],
  ])('closes by itself once %s',async(_,receipt)=>{
   const onClose=await sendWith(receipt);
   await waitFor(()=>expect(onClose).toHaveBeenCalledTimes(1));
   expect(onClose).toHaveBeenCalledWith(expect.objectContaining(receipt));
  });
  it('moves the page on after a clean send, and not after one that failed on a channel',async()=>{
   let receipt={sent:true,partialFailure:true,channels:{...both,email:{ok:false,error:'Email bounced'}}};
   vi.stubGlobal('fetch',vi.fn((url,opts)=>json(opts?.method==='POST'?receipt:preview)));
   const Opener=()=>{const open=useEstimateSend();return <button onClick={()=>open(preview.id)}>Open</button>;};
   const onSent=vi.fn();
   render(<EstimateSendProvider onSent={onSent}><Opener/></EstimateSendProvider>);
   const send=async()=>{
    fireEvent.click(screen.getByRole('button',{name:'Open'}));
    fireEvent.click(await screen.findByRole('button',{name:'Send',exact:true}));
   };
   await send();
   fireEvent.click(await screen.findByRole('button',{name:'Done'}));
   expect(onSent).not.toHaveBeenCalled();
   receipt={sent:true,channels:both};
   await send();
   await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
   expect(onSent).toHaveBeenCalledTimes(1);
  });
  it.each([
   ['one channel failed',{sent:true,partialFailure:true,channels:{...both,email:{ok:false,real:false,error:'Email bounced'}}},200,/Email bounced/],
   ['nothing was sent',{sent:false,channels:{sms:{ok:false,error:'SMS suppressed'}}},422,/SMS suppressed/],
   ['a channel is uncertain',{sent:true,channels:{...both,sms:{ok:true,uncertain:true}}},200,/provider outcome uncertain/],
   ['a grouped property was not published',{sent:true,channels:both,groupPublicationFailures:1},200,/grouped properties were not published/],
   ['the photo assessment was left out',{sent:true,channels:both,photoAssessment:'skipped'},200,/without the photo assessment/],
   ['it is an earlier receipt',{sent:true,replayed:true,channels:both},200,/No new message was sent/],
  ])('stays open to read when %s',async(_,receipt,status,text)=>{
   const onClose=await sendWith(receipt,status);
   expect(await screen.findByText(text)).toBeInTheDocument();
   expect(onClose).not.toHaveBeenCalled();
   fireEvent.click(screen.getByRole('button',{name:'Done'}));
   expect(onClose).toHaveBeenCalledTimes(1);
  });
 });
 describe('the photo assessment box',()=>{
  const offer={type:'lawn',id:'11111111-2222-4333-8444-555555555555',label:'Lawn assessment, Dec 21, 2026: chinch bug activity'};
  const BOX=/Show the photo assessment on the estimate page/;
  const posted=(fetcher)=>fetcher.mock.calls.filter(([,o])=>o?.method==='POST').map(([,o])=>JSON.parse(o.body));
  const open=async(fetcher)=>{
   vi.stubGlobal('fetch',fetcher);
   render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
   fireEvent.click(await screen.findByRole('radio',{name:'Text message',exact:true}));
  };
  const confirm=()=>fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  const answering=(shown,sent)=>vi.fn((url,opts)=>opts?.method==='POST'?json({sent:true,channels:{sms:{ok:true,real:true}},...sent}):json({...preview,...shown}));

  it('starts ticked with the assessment named, and the send carries it',async()=>{
   const fetcher=answering({photoAssessmentOffer:offer},{photoAssessment:'frozen'});
   await open(fetcher);
   expect(screen.getByRole('checkbox',{name:BOX})).toBeChecked();
   expect(screen.getByText(/Lawn assessment, Dec 21, 2026: chinch bug activity/)).toBeInTheDocument();
   expect(screen.getByRole('link',{name:'Review assessment'})).toHaveAttribute('href',`/admin/lawn-assessments?open=lawn:${offer.id}`);
   confirm();
   await waitFor(()=>expect(posted(fetcher)).toHaveLength(1));
   expect(posted(fetcher)[0].photoAssessment).toEqual({type:'lawn',id:offer.id});
  });
  it('unticked, the send says to leave it off',async()=>{
   const fetcher=answering({photoAssessmentOffer:offer});
   await open(fetcher);
   fireEvent.click(screen.getByRole('checkbox',{name:BOX}));
   confirm();
   await waitFor(()=>expect(posted(fetcher)).toHaveLength(1));
   expect(posted(fetcher)[0].photoAssessment).toBe(false);
  });
  it('with no assessment to show there is no box and the send names none',async()=>{
   const fetcher=answering({});
   await open(fetcher);
   expect(screen.queryByRole('checkbox',{name:BOX})).not.toBeInTheDocument();
   confirm();
   await waitFor(()=>expect(posted(fetcher)).toHaveLength(1));
   expect(posted(fetcher)[0]).not.toHaveProperty('photoAssessment');
  });
  it('says so when the estimate went out and the assessment did not reach the page',async()=>{
   await open(answering({photoAssessmentOffer:offer},{photoAssessment:'skipped'}));
   confirm();
   expect(await screen.findByText(/The estimate went out without the photo assessment/)).toBeInTheDocument();
  });
  it('an assessment that is no longer ready stops the send, reads the box again and lets staff send without it',async()=>{
   let posts=0;
   const refusal='That photo assessment can no longer go on this estimate. Nothing was sent. Check the box again, then send.';
   const fetcher=vi.fn((url,opts)=>{
    if(opts?.method!=='POST') return json(posts?preview:{...preview,photoAssessmentOffer:offer});
    posts++;
    return posts===1?json({error:refusal,code:'PHOTO_ASSESSMENT_NOT_READY'},409):json({sent:true,channels:{sms:{ok:true,real:true}}});
   });
   await open(fetcher);
   confirm();
   expect(await screen.findByText(refusal)).toBeInTheDocument();
   await waitFor(()=>expect(screen.queryByRole('checkbox',{name:BOX})).not.toBeInTheDocument());
   confirm();
   await waitFor(()=>expect(posted(fetcher)).toHaveLength(2));
   const [first,second]=posted(fetcher);
   expect(second).not.toHaveProperty('photoAssessment');
   expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
  });
 });
 it('defaults draft yard-finding estimates to next 9:00 AM ET and supports 1-tap Send now instead',async()=>{
  const futureIso=new Date(Date.now()+30*86400000).toISOString();
  const previewYard={
   ...preview,
   status:'draft',
   fieldFinding:{
    isYardFinding:true,
    gateMode:'pilot',
    hasPhoto:true,
    photoUrl:'https://signed.example/yard.jpg',
    showPhotoToCustomer:false,
    photoRemoved:false,
    observationKey:'spreading_weeds',
    observationChoices:{spreading_weeds:'Weeds spreading in lawn'},
    defaultScheduledAt:futureIso,
    thirdPartyPayerWarning:null,
   },
  };
  const fetcher=vi.fn((url,opts)=>opts?.method==='POST'
   ? json({sent:true,channels:{email:{ok:true,providerAccepted:true}}})
   : json(previewYard));
  vi.stubGlobal('fetch',fetcher);
  render(<EstimateSendDialog request={{id:preview.id}} onClose={vi.fn()}/>);
  const input=await screen.findByLabelText('Send later in Eastern time');
  expect(input).toHaveValue(etDatetimeLocalValue(futureIso));
  expect(screen.getByRole('button',{name:'Schedule',exact:true})).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button',{name:'Send now instead'}));
  expect(input).toHaveValue('');
  fireEvent.click(screen.getByRole('radio',{name:'Email',exact:true}));
  fireEvent.click(screen.getByRole('button',{name:'Send',exact:true}));
  await waitFor(()=>expect(fetcher.mock.calls.filter(([,o])=>o?.method==='POST')).toHaveLength(1));
  const body=JSON.parse(fetcher.mock.calls.find(([,o])=>o?.method==='POST')[1].body);
  expect(body.scheduledAt).toBeNull();
 });

 it('requires loaded preview before enabling photo, locks confirm while saving, syncs editVersion, and notifies editor on cancel',async()=>{
  const futureIso=new Date(Date.now()+30*86400000).toISOString();
  let shown=false;
  let resolvePhotoPost;
  const fetcher=vi.fn((url,opts)=>{
   if(url.includes('/field-finding-photo')&&opts?.method==='POST'){
    const body=JSON.parse(opts.body);
    expect(body.expectedEditVersion).toBe('edit-v1');
    shown=body.showPhotoToCustomer===true;
    return new Promise((resolve)=>{ resolvePhotoPost=()=>resolve(json({ok:true,editVersion:'edit-v2',fieldFinding:{showPhotoToCustomer:shown}})); });
   }
   if(url.endsWith('/send')&&opts?.method==='POST'){
    return json({sent:true,channels:{email:{ok:true,providerAccepted:true}}});
   }
   return json({
    ...preview,
    status:'draft',
    editVersion:shown?'edit-v2':'edit-v1',
    fieldFinding:{
     isYardFinding:true,gateMode:'pilot',hasPhoto:true,photoUrl:'https://signed.example/yard.jpg',showPhotoToCustomer:shown,photoRemoved:false,
     observationKey:'spreading_weeds',observationChoices:{spreading_weeds:'Weeds spreading in lawn'},
     defaultScheduledAt:futureIso,thirdPartyPayerWarning:null,
    },
   });
  });
  vi.stubGlobal('fetch',fetcher);
  const onClose=vi.fn();
  render(<EstimateSendDialog request={{id:preview.id}} onClose={onClose}/>);
  const toggle=await screen.findByRole('checkbox',{name:/Show photo to customer/i});
  expect(toggle).toBeDisabled();
  fireEvent.load(screen.getByAltText('Yard finding photo'));
  expect(toggle).not.toBeDisabled();
  fireEvent.click(screen.getByRole('radio',{name:'Email',exact:true}));
  fireEvent.click(toggle);
  expect(screen.getByRole('button',{name:'Cancel'})).toBeDisabled();
  expect(screen.getByRole('button',{name:'Close'})).toBeDisabled();
  resolvePhotoPost();
  await waitFor(()=>expect(screen.getByRole('checkbox',{name:/Show photo to customer/i})).toBeChecked());
  await waitFor(()=>expect(screen.getByRole('button',{name:'Schedule',exact:true})).not.toBeDisabled());
  expect(screen.queryByText(/This offer changed since the editor loaded/i)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'Cancel'}));
  expect(onClose).toHaveBeenCalledWith({fieldFindingUpdated:true});
 });
});
