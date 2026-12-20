// OpenVPN profiles: CrossTerm's built-in client on Android, NetworkManager on
// Linux, the installed OpenVPN client on macOS and Windows (see vpn.rs).
import { useCallback, useEffect, useRef, useState } from 'react';
import { backend, type VpnEntry, type VpnListing, type VpnStatus } from './backend';
import { errText, notify } from './store';
import { IS_ANDROID } from './term/manager';

export function VpnTab() {
  const [list, setList] = useState<VpnListing | null>(null);
  const [status, setStatus] = useState<VpnStatus | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [asking, setAsking] = useState<VpnEntry | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const logRef = useRef<HTMLPreElement>(null);

  const refresh = useCallback(async () => {
    try {
      const l = await backend.vpnList();
      setList(l);
      if (l.method === 'android') setStatus(await backend.vpnStatus());
    } catch (e) {
      setErr(errText(e));
    }
  }, []);
  useEffect(() => {
    refresh();
    const t = window.setInterval(refresh, 2000);
    return () => window.clearInterval(t);
  }, [refresh]);
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [status?.log.length, showLog]);

  const importFile = async (f: File) => {
    setErr('');
    try {
      if (f.size > 512 * 1024) throw new Error('That file is too large for an OpenVPN profile');
      const e = await backend.vpnImport(f.name, await f.text());
      notify(`Added VPN profile ${e.name}`, 'info');
      refresh();
    } catch (e) {
      setErr(errText(e));
    }
  };

  const connect = async (p: VpnEntry, creds = { user: '', password: '', keyPass: '', remember: false }) => {
    setErr('');
    // The built-in client needs any password up front; NetworkManager asks for its own.
    if (list?.method === 'android' && !asking && ((p.needsAuth && !(p.user && p.hasPassword)) || p.needsKeyPass)) {
      setAsking(p);
      return;
    }
    setBusy(p.id);
    setAsking(null);
    try {
      await backend.vpnConnect(p.id, creds);
      if (list?.method === 'android') setShowLog(false);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
      refresh();
    }
  };
  const disconnect = async (p: VpnEntry) => {
    setErr('');
    setBusy(p.id);
    try {
      await backend.vpnDisconnect(p.id);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(null);
      refresh();
    }
  };
  const remove = async (p: VpnEntry) => {
    if (confirmDel !== p.id) {
      setConfirmDel(p.id);
      return;
    }
    setConfirmDel(null);
    try {
      await backend.vpnDelete(p.id);
      refresh();
    } catch (e) {
      setErr(errText(e));
    }
  };

  const android = list?.method === 'android';
  const live = android && status && (status.state === 'connected' || status.state === 'connecting');
  return (
    <div className="vpn">
      <div className="diag-row">
        <button className="btn primary" onClick={() => fileRef.current?.click()}>Import .ovpn…</button>
        <input ref={fileRef} type="file" accept={IS_ANDROID ? undefined : '.ovpn,.conf'} hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) importFile(f); }} />
        <span className="field-note" style={{ margin: 0 }}>{list?.note || (android ? 'Connects with CrossTerm’s built-in OpenVPN client. Android asks once for permission to create a VPN.' : '')}</span>
      </div>
      {android && status && status.state !== 'idle' && (
        <div className={`vpn-state ${status.state}`}>
          <b>{status.profile}</b>: {status.detail}{status.ip ? ` · ${status.ip}` : ''}
        </div>
      )}
      {android && status?.state === 'idle' && status.detail && status.detail !== 'Disconnected' && <div className="vpn-state">{status.detail}</div>}
      {err && <div className="err-text">{err}</div>}
      {asking && <Creds p={asking} onCancel={() => setAsking(null)} onGo={(c) => connect(asking, c)} />}
      <div className="vpn-list">
        {!list && <div className="note">Loading…</div>}
        {list && !list.profiles.length && <div className="empty-line">No VPN profiles yet. Import an .ovpn file exported by your VPN server (certificates inline).</div>}
        {list?.profiles.map((p) => (
          <div key={p.id} className={`vpn-row ${p.active ? 'on' : ''}`}>
            <span className={`dot ${p.active ? '' : 'off'}`} />
            <span className="vpn-name" title={p.name}>{p.name}</span>
            <span className="chip">{p.source === 'networkmanager' ? 'NetworkManager' : 'CrossTerm'}</span>
            <span className="spacer" />
            {p.active || (android && live && status?.profile === p.name) ? (
              <button className="btn" disabled={busy === p.id} onClick={() => disconnect(p)}>Disconnect</button>
            ) : (
              <button className="btn primary" disabled={!!busy || (android && !!live)} onClick={() => connect(p)}>{busy === p.id ? 'Connecting…' : 'Connect'}</button>
            )}
            {p.source === 'crossterm' &&
              (confirmDel === p.id ? (
                <>
                  <button className="btn danger" onClick={() => remove(p)} title={list?.method === 'nm' ? 'NetworkManager keeps the connection made from it' : undefined}>Really delete?</button>
                  <button className="btn" onClick={() => setConfirmDel(null)}>Keep</button>
                </>
              ) : (
                <button className="iconbtn small" title="Delete this profile" onClick={() => remove(p)}>✕</button>
              ))}
          </div>
        ))}
      </div>
      {android && !!status?.log.length && (
        <>
          <button className="btn tiny" onClick={() => setShowLog((v) => !v)}>{showLog ? 'Hide log' : 'Show log'}</button>
          {showLog && <pre ref={logRef} className="diag-out">{status.log.join('\n')}</pre>}
        </>
      )}
    </div>
  );
}

function Creds({ p, onGo, onCancel }: { p: VpnEntry; onGo: (c: { user: string; password: string; keyPass: string; remember: boolean }) => void; onCancel: () => void }) {
  const [user, setUser] = useState(p.user);
  const [password, setPassword] = useState('');
  const [keyPass, setKeyPass] = useState('');
  const [remember, setRemember] = useState(p.hasPassword);
  return (
    <form className="vpn-creds" onSubmit={(e) => { e.preventDefault(); onGo({ user, password, keyPass, remember }); }}>
      <div className="subhead">Connect {p.name}</div>
      {p.needsAuth && (
        <>
          <input value={user} onChange={(e) => setUser(e.target.value)} placeholder="VPN user name" aria-label="VPN user name" autoCapitalize="off" autoCorrect="off" />
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder={p.hasPassword ? 'Saved password (type to change)' : 'Password'} aria-label="VPN password" />
          <label className="check"><input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember the password on this device</label>
        </>
      )}
      {p.needsKeyPass && <input type="password" value={keyPass} onChange={(e) => setKeyPass(e.target.value)} placeholder="Private key passphrase" aria-label="Private key passphrase" />}
      <div className="row">
        <button className="btn primary" type="submit" disabled={p.needsAuth && (!user.trim() || (!password && !p.hasPassword))}>Connect</button>
        <button className="btn" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
