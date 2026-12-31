import {useEffect,useRef,type ReactNode} from 'react';
import type {AppStore} from './store';
import {BilibiliSession} from './bilibili-session';
import {NativeShell} from './native-shell';
import {ReadingPreferences,type ReadingPreferencesController} from '../reading-preferences/preferences';
import {SubtitleRecovery} from '../recovery-import/recovery';
import {Recovery} from './recovery';

/** Settings stay mounted so closing the surface never destroys an import draft. */
export function Settings({store,preferences,open,onOpenChange,onExportBackup,storageSettings}:{
    store:AppStore;preferences:ReadingPreferencesController;open:boolean;onOpenChange:(open:boolean)=>void;onExportBackup:()=>void;storageSettings?:ReactNode;
}) {
    const host=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null);
    const close=()=>{onOpenChange(false);trigger.current?.focus();};
    useEffect(()=>{
        const showUpdates=()=>{onOpenChange(true);};
        window.addEventListener('coconut-open-updates',showUpdates);
        return()=>window.removeEventListener('coconut-open-updates',showUpdates);
    },[onOpenChange]);
    return <div className="app-settings" ref={host} data-open={open||undefined}
        onKeyDown={event=>{if(open&&event.key==='Escape'&&!event.defaultPrevented&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();close();}}}>
        <button ref={trigger} type="button" className="app-settings-trigger" aria-expanded={open} aria-haspopup="dialog" onClick={()=>onOpenChange(!open)}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3" fill="var(--surface)"/><circle cx="15" cy="17" r="3" fill="var(--surface)"/></svg><span className="toolbar-label">设置</span></button>
        <section className="settings-panel" role={open?'dialog':undefined} aria-label="设置" hidden={!open}>
            <header className="settings-heading"><div><h2>设置</h2></div><button type="button" aria-label="关闭设置" onClick={close}>×</button></header>
            <div className="settings-group"><div><h2>阅读与外观</h2></div><div><ReadingPreferences controller={preferences} expanded/></div></div>
            <div className="settings-group settings-connections"><div><h2>来源连接</h2></div><div><BilibiliSession disabled={store.getSnapshot().dirty}/></div></div>
            <div className="settings-group"><div><h2>数据与导入</h2></div><div><button className="settings-backup" data-native-command="backup-library" onClick={onExportBackup}>导出完整备份<span aria-hidden="true">↗</span></button><SubtitleRecovery store={store} label="导入本地字幕" active={open}/><Recovery store={store}/>{storageSettings}</div></div>
            <NativeShell store={store} onSettingsChange={onOpenChange}/>
        </section>
    </div>;
}
