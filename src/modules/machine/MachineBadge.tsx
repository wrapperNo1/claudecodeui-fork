import { memo, useEffect, useRef, useState } from 'react';

type MachineInfo = { machine: string; role: 'primary' | 'failover' };

const POLL_MS = 15_000;

/**
 * Names the machine that is serving this page, as a compact pill that sits inside the usage bar's first line.
 * With active/passive failover behind one URL, it turns amber on the failover machine. Hidden until the first reading.
 */
function MachineBadge() {
  const [info, setInfo] = useState<MachineInfo | null>(null);
  const [offline, setOffline] = useState(false);
  // Session ids differ between machines, so a list loaded from one must not be merged with another's.
  const machineRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = async () => {
      try {
        const response = await fetch('/health', { cache: 'no-store' });
        const body = (await response.json()) as Partial<MachineInfo>;
        if (!cancelled && body.machine) {
          if (machineRef.current && machineRef.current !== body.machine) {
            window.location.reload();
            return;
          }
          machineRef.current = body.machine;
          setInfo({ machine: body.machine, role: body.role === 'failover' ? 'failover' : 'primary' });
          setOffline(false);
        }
      } catch {
        if (!cancelled) {
          setOffline(true);
        }
      }
    };
    void read();
    const timer = window.setInterval(read, POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!info) {
      return undefined;
    }
    const original = document.title.replace(/^\[[^\]]+\] /, '');
    document.title = info.role === 'failover' ? `[${info.machine}] ${original}` : original;
    return () => {
      document.title = original;
    };
  }, [info]);

  if (!info) {
    return null;
  }

  const failover = info.role === 'failover';
  // "Ansari-PC (CachyOS)" -> "Ansari-PC": the full name stays in the tooltip, the pill stays short enough for one line.
  const shortName = info.machine.replace(/\s*\(.*\)\s*$/, '');
  return (
    <span
      className={`inline-flex min-w-0 max-w-32 shrink items-center gap-1 truncate rounded px-1.5 text-[10px] font-semibold leading-4 ${
        failover ? 'bg-amber-500 text-black' : 'bg-emerald-600/20 text-emerald-700 dark:text-emerald-300'
      }`}
      title={`${info.machine}${failover ? ': failover machine, the primary is not answering' : ': primary machine'}${offline ? ' (reconnecting...)' : ''}`}
    >
      <span className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-current ${offline ? 'animate-pulse' : ''}`} />
      <span className="truncate">{failover ? `${shortName} · failover` : shortName}</span>
    </span>
  );
}

export default memo(MachineBadge);
