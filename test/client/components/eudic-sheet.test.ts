import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { TestElement, installTestDom, settleDom } from '../helpers/dom';
vi.mock('../../../src/client/services/api', async original => ({
  ...await original<typeof import('../../../src/client/services/api')>(),
  getEudicCategories: vi.fn(), getEudicWord: vi.fn(), getEudicWords: vi.fn(), addEudicWord: vi.fn(), translateReadingSegments: vi.fn(),
}));
import { EudicSheet } from '../../../src/client/components/article/EudicSheet';
import { ApiError, getEudicCategories, getEudicWord, getEudicWords, addEudicWord, translateReadingSegments } from '../../../src/client/services/api';
let body: TestElement, article: TestElement, paragraph: TestElement, sheet: EudicSheet;
const find = (predicate: (el: TestElement) => boolean) => body.find(predicate)!;
const button = (text: string) => find(el => el.tagName === 'BUTTON' && el.textContent === text);
const fireDoc = (event: string, details?: unknown) => (document as unknown as TestElement).fire(event, details);
function select(word = 'éclair', context = 'Un éclair dans le ciel.') {
  paragraph.textContent = context;
  Object.assign(window, { getSelection: () => ({ rangeCount: 1, anchorNode: paragraph, focusNode: paragraph, toString: () => word }) });
  fireDoc('selectionchange');
}
function open() { button('French study list').fire('pointerdown'); button('French study list').fire('click'); }
function close() { button('×').fire('click'); }
function status() { return find(el => el.attrs.role === 'status').textContent; }
beforeEach(() => {
  installTestDom(); vi.resetAllMocks();
  vi.mocked(getEudicWord).mockResolvedValue(null); vi.mocked(getEudicCategories).mockResolvedValue([]);
  const storage = new Map<string,string>();
  vi.stubGlobal('localStorage',{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value),removeItem:(key:string)=>storage.delete(key)});
  body = document.body as unknown as TestElement;
  const scroller = new TestElement('main'); scroller.scrollTop = 732;
  article = new TestElement('article'); paragraph = new TestElement('p'); article.appendChild(paragraph); scroller.appendChild(article); body.appendChild(scroller);
  sheet = new EudicSheet(article as unknown as HTMLElement);
});
afterEach(()=>{sheet.destroy();vi.unstubAllGlobals();});
it('keeps an entry outside the scrolling article and makes zero account calls on open/reopen',()=>{
  open(); close(); open();
  for(const fn of [getEudicCategories,getEudicWord,getEudicWords,addEudicWord])expect(fn).not.toHaveBeenCalled();
  expect(find(el=>el.className==='eudic-reading-tools').parentElement).toBe(body);
});
it('captures word and paragraph BEFORE the pointer default action clears the system selection',()=>{
  select(); button('French study list').fire('pointerdown');
  Object.assign(window,{getSelection:()=>null});fireDoc('selectionchange');button('French study list').fire('click');
  expect(find(el=>el.tagName==='INPUT').value).toBe('éclair');expect(find(el=>el.tagName==='TEXTAREA').value).toBe('Un éclair dans le ciel.');
});
it('captures touch and keyboard selection snapshots, preserving an editable draft on reopening',()=>{
  select();button('French study list').fire('touchstart');Object.assign(window,{getSelection:()=>null});open();
  find(el=>el.tagName==='TEXTAREA').value='Edited sentence';close();open();
  expect(find(el=>el.tagName==='TEXTAREA').value).toBe('Edited sentence');
});
it('preserves article DOM and scroll position; dismisses keyboard and restores focus without rerendering',async()=>{
  open();const input=find(el=>el.tagName==='INPUT');input.focus();article.parentElement!.scrollTop=740;
  close();await settleDom();expect(article.parentElement!.scrollTop).toBe(732);expect(article.children[0]).toBe(paragraph);
  expect(find(el=>el.className==='eudic-sheet').hidden).toBe(true);expect(document.activeElement).toBe(button('French study list'));
  expect(article.parentElement!.inert).toBe(false);
});
it('supports Escape, backdrop dismissal and focus wrapping, while keeping advanced browsing collapsed',()=>{
  open();expect(find(el=>el.tagName==='DETAILS').open).toBe(false);
  const event={key:'Tab',shiftKey:true,preventDefault:vi.fn()};fireDoc('keydown',event);expect(event.preventDefault).toHaveBeenCalled();
  fireDoc('keydown',{key:'Escape'});expect(find(el=>el.className==='eudic-sheet').hidden).toBe(true);
  open();find(el=>el.className==='eudic-sheet').fire('click');expect(find(el=>el.className==='eudic-sheet').hidden).toBe(true);
});
it('restores the last successful category only AFTER an explicit load, and forgets a removed category',async()=>{
  localStorage.setItem('cfrss.eudic_category.fr','old');open();
  expect(getEudicCategories).not.toHaveBeenCalled();vi.mocked(getEudicCategories).mockResolvedValue([{id:'old',name:'Lecture',language:'fr'}]);
  button('Load study lists').fire('click');await settleDom();expect(find(el=>el.tagName==='SELECT').value).toBe('old');
  vi.mocked(getEudicCategories).mockResolvedValue([{id:'new',name:'New',language:'fr'}]);button('Load study lists').fire('click');await settleDom();
  expect(find(el=>el.tagName==='SELECT').value).toBe('');expect(localStorage.getItem('cfrss.eudic_category.fr')).toBeNull();
});
it('remembers a successful save category and keeps success feedback visible until closed',async()=>{
  select();open();await settleDom();vi.mocked(getEudicCategories).mockResolvedValue([{id:'123',name:'Lecture',language:'fr'}]);
  button('Load study lists').fire('click');await settleDom();find(el=>el.tagName==='SELECT').value='123';
  vi.mocked(addEudicWord).mockResolvedValue({status:'added',word:null});button('Save word and sentence').fire('click');await settleDom();
  expect(addEudicWord).toHaveBeenCalledExactlyOnceWith({word:'éclair',categoryId:'123',contextLine:'Un éclair dans le ciel.'});
  expect(localStorage.getItem('cfrss.eudic_category.fr')).toBe('123');expect(status()).toContain('saved');close();
});
it('does not remember a duplicate as a successful move into the selected category',async()=>{
  select();open();await settleDom();find(el=>el.tagName==='SELECT').value='123';
  vi.mocked(addEudicWord).mockResolvedValue({status:'duplicate',word:null});button('Save word and sentence').fire('click');await settleDom();
  expect(localStorage.getItem('cfrss.eudic_category.fr')).toBeNull();expect(status()).toContain('unchanged');
});
it.each(['EUDIC_WRITE_UNCERTAIN','NETWORK_ERROR','REQUEST_TIMEOUT'])('does not reset%s or rate limits when hidden/reopened; never resubmits on open',async(code)=>{
  select();open();await settleDom();find(el=>el.tagName==='SELECT').value='123';
  vi.mocked(addEudicWord).mockRejectedValue(new ApiError(502,{code,message:'Uncertain',retryable:false}));
  button('Save word and sentence').fire('click');await settleDom();close();open();
  expect(button('Save word and sentence').disabled).toBe(true);expect(addEudicWord).toHaveBeenCalledOnce();
  vi.mocked(getEudicWord).mockRejectedValue(new ApiError(429,{code:'EUDIC_RATE_LIMITED',message:'Wait',retryable:false,details:{retryAfter:120}}));
  button('Find saved word').fire('click');await settleDom();close();open();button('Find saved word').fire('click');await settleDom();
  expect(getEudicWord).toHaveBeenCalledTimes(2);
});
it('allows closing while a write is pending and preserves its result without making a second write',async()=>{
  select();open();await settleDom();find(el=>el.tagName==='SELECT').value='123';let resolve!:(value:{status:'added';word:null})=>void;
  vi.mocked(addEudicWord).mockReturnValue(new Promise(r=>resolve=r));button('Save word and sentence').fire('click');close();open();
  expect(button('Save word and sentence').disabled).toBe(true);resolve({status:'added',word:null});await settleDom();
  expect(status()).toContain('saved');expect(addEudicWord).toHaveBeenCalledOnce();
});
it('cleans modal/inert state and listeners on article navigation, without late reopening',()=>{
  open();expect(article.parentElement!.inert).toBe(true);sheet.destroy();
  expect(article.parentElement!.inert).toBe(false);expect(body.find(el=>el.className==='eudic-reading-tools')).toBeUndefined();
  fireDoc('selectionchange');fireDoc('keydown',{key:'Escape'});sheet.open();expect(body.children).toHaveLength(1);
});
it('applies a new article selection on reopening without clearing edits when selection is unchanged',async()=>{
  select();open();await settleDom();close();select('été','En été à Paris.');open();
  expect(find(el=>el.tagName==='INPUT').value).toBe('été');expect(find(el=>el.tagName==='TEXTAREA').value).toBe('En été à Paris.');
});
it('does not break a successful manual save when local preference storage is unavailable',async()=>{
  select();open();await settleDom();find(el=>el.tagName==='SELECT').value='123';
  vi.stubGlobal('localStorage',{getItem(){throw new Error('unavailable');},setItem(){throw new Error('unavailable');},removeItem(){throw new Error('unavailable');}});
  vi.mocked(addEudicWord).mockResolvedValue({status:'added',word:null});button('Save word and sentence').fire('click');await settleDom();expect(status()).toContain('saved');
});
it('uses the shared VisualViewport binding for keyboard shrink/restore and cleans it on navigation',async()=>{
  sheet.destroy();
  const viewport=new TestElement('viewport') as TestElement & {height:number;offsetTop:number;scale:number};
  Object.assign(viewport,{height:800,offsetTop:0,scale:1});
  const fakeWindow=Object.assign(new TestElement('window'),{getSelection:()=>null,visualViewport:viewport,requestAnimationFrame:(cb:()=>void)=>{queueMicrotask(cb);return 1;},cancelAnimationFrame:vi.fn()});
  vi.stubGlobal('window',fakeWindow);sheet=new EudicSheet(article as unknown as HTMLElement);open();
  const root=find(el=>el.className==='eudic-reading-tools');expect(root.style.getPropertyValue('--mobile-viewport-height')).toBe('800px');
  viewport.height=410;viewport.offsetTop=32;viewport.fire('resize');await settleDom();
  expect(root.style.getPropertyValue('--mobile-viewport-height')).toBe('410px');expect(root.style.getPropertyValue('--mobile-viewport-top')).toBe('32px');
  close();viewport.height=800;viewport.offsetTop=0;viewport.fire('resize');await settleDom();
  expect(root.style.getPropertyValue('--mobile-viewport-height')).toBe('800px');expect(article.parentElement!.scrollTop).toBe(732);
  sheet.destroy();expect(viewport.listeners.resize).toHaveLength(0);
});
it('runs meaning and saved-word lookup independently, reports unknown on failure, and never auto-saves',async()=>{
  sheet.destroy();sheet=new EudicSheet(article as unknown as HTMLElement,'a');localStorage.setItem('cfrss.translation_provider','azure');
  let finish!:(value:null)=>void;vi.mocked(getEudicWord).mockImplementation(()=>new Promise(r=>finish=r));
  vi.mocked(translateReadingSegments).mockResolvedValue({texts:['闪电','天空中的一道闪电。'],complete:true,cached:false,scope:'meaning'});
  select();open();await settleDom();expect(translateReadingSegments).toHaveBeenCalledOnce();expect(getEudicWord).toHaveBeenCalledOnce();
  expect(find(el=>el.className==='eudic-panel__meaning').textContent).toContain('闪电');expect(status()).toContain('查询中');expect(addEudicWord).not.toHaveBeenCalled();
  finish(null);await settleDom();close();vi.mocked(getEudicWord).mockRejectedValue(new ApiError(0,{code:'NETWORK_ERROR',message:'Offline',retryable:false}));open();await settleDom();
  expect(status()).toContain('未知');expect(translateReadingSegments).toHaveBeenCalledOnce();expect(getEudicWord).toHaveBeenCalledTimes(2);
});

it('captures a selected article title as context without inventing a sentence',async()=>{
 const title=new TestElement('h1');title.textContent='Un été à Paris';article.appendChild(title);
 Object.assign(window,{getSelection:()=>({rangeCount:1,anchorNode:title,focusNode:title,toString:()=> 'été'})});fireDoc('selectionchange');open();
 expect(find(el=>el.tagName==='TEXTAREA').value).toBe('Un été à Paris');
 expect(button('×').attrs['aria-label']).toBe('Close French assistant');
});
it('reopens with more options and long context collapsed, keeps save outside the scroll area and reuses loaded categories',async()=>{
 vi.mocked(getEudicCategories).mockResolvedValue([{id:'123',name:'Lecture',language:'fr'}]);
 select('été','Un été. '.repeat(50));open();await settleDom();
 const more=find(el=>el.className==='eudic-panel__more'),context=find(el=>el.className==='eudic-panel__context');
 expect(context.hidden).toBe(false);context.open=true;more.open=true;close();open();await settleDom();
 expect(more.open).toBe(false);expect(context.open).toBe(false);
 expect(getEudicCategories).toHaveBeenCalledOnce();expect(getEudicWord).toHaveBeenCalledTimes(2);
 expect(button('Save word and sentence').parentElement?.parentElement?.className).toBe('eudic-panel__footer');
 button('选择生词本').fire('click');await settleDom();expect(more.open).toBe(true);expect(status()).toBe('请选择目标生词本。');expect(getEudicCategories).toHaveBeenCalledOnce();
});
