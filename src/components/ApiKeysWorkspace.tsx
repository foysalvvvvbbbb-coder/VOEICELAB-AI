import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, Copy, Check, Trash2, Plus, Loader2 } from 'lucide-react';
import { fetchApiJson } from '../utils/apiClient';
import { useFirebaseAuth } from '../contexts/FirebaseAuthContext';

interface ApiKeyView {
  keyId: string;
  prefix: string;
  label: string;
  ownerEmail: string | null;
  scope: 'owner' | 'user';
  monthlyCharLimit: number;
  usedThisMonth: number;
  remainingThisMonth: number | null;
  totalRequests: number;
  revoked: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export const ApiKeysWorkspace: React.FC = () => {
  const { user, isOwner } = useFirebaseAuth();
  const [keys, setKeys] = useState<ApiKeyView[]>([]);
  const [label, setLabel] = useState('');
  const [limit, setLimit] = useState('');
  const [newKey, setNewKey] = useState('');
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const data = await fetchApiJson<{ keys: ApiKeyView[] }>('/api/v1/keys');
      setKeys(data.keys || []);
    } catch (e: any) {
      setError(e?.message || 'API keys load failed.');
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    setError('');
    setNewKey('');
    try {
      const data = await fetchApiJson<{ apiKey: string }>('/api/v1/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: label.trim() || 'My API Key',
          ...(isOwner && limit.trim() !== '' ? { monthlyCharLimit: Number(limit) } : {})
        })
      });
      setNewKey(data.apiKey);
      setLabel('');
      await load();
    } catch (e: any) {
      setError(e?.message || 'API key create failed.');
    } finally {
      setBusy(false);
    }
  };

  const revoke = async (keyId: string) => {
    if (!window.confirm('এই API key বন্ধ করে দেবেন? বন্ধ করলে আর কাজ করবে না।')) return;
    await fetchApiJson(`/api/v1/keys/${keyId}`, { method: 'DELETE' });
    await load();
  };

  const copyNew = async () => {
    await navigator.clipboard.writeText(newKey);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!user) {
    return (
      <div className="p-6 text-[#A2B5AA]">API key বানাতে আগে Google দিয়ে লগইন করুন।</div>
    );
  }

  return (
    <div className="p-4 sm:p-6 space-y-5 max-w-3xl mx-auto">
      <div>
        <h2 className="text-xl font-bold text-[#F4F8F5] flex items-center gap-2">
          <KeyRound className="w-5 h-5 text-[#42D9A0]" /> VoiceLab API Keys
        </h2>
        <p className="text-sm text-[#A2B5AA] mt-1">
          {isOwner
            ? 'আপনার owner key unlimited। ইউজারদের key-তে মাসে ১০,০০০ অক্ষর limit থাকে।'
            : 'আপনার key দিয়ে বাইরের অ্যাপ থেকে VoiceLab-এর ভয়েস ব্যবহার করতে পারবেন। মাসে ১০,০০০ অক্ষর limit।'}
        </p>
      </div>

      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 space-y-3">
        <div className="flex flex-col sm:flex-row gap-2">
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="Key-এর নাম (যেমন: আমার অ্যাপ)"
            className="flex-1 bg-[#0B1712] border border-[#19352A] rounded-xl px-3 py-2.5 text-sm text-[#F4F8F5] outline-none"
          />
          {isOwner && (
            <input
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              placeholder="মাসিক limit (0 = unlimited)"
              inputMode="numeric"
              className="sm:w-52 bg-[#0B1712] border border-[#19352A] rounded-xl px-3 py-2.5 text-sm text-[#F4F8F5] outline-none"
            />
          )}
          <button
            type="button"
            onClick={create}
            disabled={busy}
            className="flex items-center justify-center gap-2 bg-[#16A36A] hover:bg-[#12875a] text-white font-semibold rounded-xl px-4 py-2.5 text-sm cursor-pointer disabled:opacity-60"
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
            নতুন API Key
          </button>
        </div>
        {error && <p className="text-sm text-red-400">{error}</p>}
        {newKey && (
          <div className="bg-[#0B1712] border border-[#16A36A]/60 rounded-xl p-3 space-y-2">
            <p className="text-xs text-[#42D9A0] font-semibold">
              এখনই কপি করে রাখুন — এই key আর কখনো দেখানো হবে না।
            </p>
            <div className="flex items-center gap-2">
              <code className="flex-1 break-all text-xs text-[#F4F8F5]">{newKey}</code>
              <button
                type="button"
                onClick={copyNew}
                className="shrink-0 flex items-center gap-1 bg-[#19352A] text-[#F4F8F5] rounded-lg px-3 py-2 text-xs cursor-pointer"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'কপি হয়েছে' : 'কপি'}
              </button>
            </div>
          </div>
        )}
      </div>

      <div className="space-y-2">
        {keys.length === 0 && <p className="text-sm text-[#A2B5AA]">এখনো কোনো API key নেই।</p>}
        {keys.map((k) => (
          <div
            key={k.keyId}
            className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4 flex items-start justify-between gap-3"
          >
            <div className="min-w-0">
              <p className="font-semibold text-[#F4F8F5] text-sm">
                {k.label}{' '}
                <span className="text-xs font-normal text-[#42D9A0]">
                  {k.scope === 'owner' ? 'OWNER' : 'USER'}
                </span>
                {k.revoked && <span className="text-xs text-red-400"> · বন্ধ</span>}
              </p>
              <p className="text-xs text-[#A2B5AA] mt-1 break-all">
                {k.prefix}… {k.ownerEmail ? `· ${k.ownerEmail}` : ''}
              </p>
              <p className="text-xs text-[#A2B5AA] mt-1">
                এই মাসে ব্যবহার: {k.usedThisMonth.toLocaleString()} অক্ষর
                {k.monthlyCharLimit === 0
                  ? ' · limit: unlimited'
                  : ` · বাকি: ${(k.remainingThisMonth ?? 0).toLocaleString()} / ${k.monthlyCharLimit.toLocaleString()}`}
                {' · '}মোট request: {k.totalRequests}
              </p>
            </div>
            {!k.revoked && (
              <button
                type="button"
                onClick={() => revoke(k.keyId)}
                className="shrink-0 flex items-center gap-1 text-red-400 bg-red-500/10 rounded-lg px-3 py-2 text-xs cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" /> বন্ধ করুন
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="bg-[#12231D] border border-[#19352A] rounded-2xl p-4">
        <p className="text-sm font-semibold text-[#F4F8F5] mb-2">কীভাবে ব্যবহার করবেন</p>
        <pre className="text-[11px] leading-relaxed text-[#A2B5AA] overflow-x-auto whitespace-pre">{`curl -X POST https://voeicelab-ai.onrender.com/api/v1/tts \\
  -H "x-api-key: vl_live_আপনার_key" \\
  -H "Content-Type: application/json" \\
  -d '{"text":"আসসালামু আলাইকুম","language":"bn"}' \\
  --output voice.mp3

ভয়েসের তালিকা:  GET /api/v1/voices
ব্যবহারের হিসাব: GET /api/v1/usage`}</pre>
      </div>
    </div>
  );
};
