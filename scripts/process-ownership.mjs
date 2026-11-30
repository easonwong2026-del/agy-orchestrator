import { execFileSync } from 'node:child_process';

// A PID is only a hint. Product ownership is the recorded process start time,
// process group and command from the operating system process table.
const fieldPattern = /^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

export function readProcess(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return null;
  let output;
  try {
    output = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='], {
      encoding: 'utf8', timeout: 1000, maxBuffer: 64 * 1024,
    }).trim();
  } catch {
    return null;
  }
  if (!output) return null;
  const match = fieldPattern.exec(output);
  if (!match) return null;
  return {
    pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), stat: match[4],
    start: match[5].replace(/\s+/g, ' '), command: match[6].trim(),
  };
}

export function processRecord(pid) {
  const value = readProcess(pid);
  if (!value) return null;
  return { pid: value.pid, pgid: value.pgid, start: value.start, command: value.command };
}

export function parseProcessRecord(value) {
  if (!value) return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return parsed && Number.isSafeInteger(parsed.pid) && typeof parsed.start === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

// A record is live only when the current process still has the same start time,
// process group and (optionally) the expected command. This rejects PID reuse.
export function isProcess(record, { commandIncludes = null } = {}) {
  const value = parseProcessRecord(record);
  if (!value) return false;
  const current = readProcess(value.pid);
  if (!current || current.stat.startsWith('Z') || current.start !== value.start) return false;
  if (value.pgid && current.pgid !== value.pgid) return false;
  if (commandIncludes && !current.command.includes(commandIncludes)) return false;
  return true;
}

export function processGroupMembers(pgid) {
  if (!Number.isSafeInteger(pgid) || pgid < 2) return [];
  try {
    const listing = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat=,lstart=,command='], {
      encoding: 'utf8', timeout: 1000, maxBuffer: 1024 * 1024,
    });
    return listing.split('\n').map(line => {
      const value = fieldPattern.exec(line.trim());
      if (!value || Number(value[3]) !== pgid) return null;
      return { pid: Number(value[1]), ppid: Number(value[2]), pgid: Number(value[3]), stat: value[4],
        start: value[5].replace(/\s+/g, ' '), command: value[6].trim() };
    }).filter(Boolean);
  } catch {
    return null;
  }
}

export function processGroupState(record) {
  const value = parseProcessRecord(record);
  if (!value) return 'unconfirmed';
  const current = readProcess(value.pid);
  if (!current) {
    const members = processGroupMembers(value.pgid);
    if (members === null) return 'unconfirmed';
    if (!members.length) return 'group_absent';
    if (members.every(member => member.stat.startsWith('Z'))) return 'zombies_only';
    return 'members_present';
  }
  if (current.start !== value.start) {
    const members = processGroupMembers(value.pgid);
    if (members === null) return 'unconfirmed';
    return members.some(member => member.start === value.start && !member.stat.startsWith('Z')) ? 'members_present' : 'group_absent';
  }
  if (current.stat.startsWith('Z')) {
    const members = processGroupMembers(value.pgid);
    if (members === null) return 'unconfirmed';
    return members.every(member => member.stat.startsWith('Z')) ? 'zombies_only' : 'members_present';
  }
  return 'leader_present';
}

export function describeProcess(record) {
  const value = parseProcessRecord(record);
  if (!value) return null;
  return { pid: value.pid, pgid: value.pgid, start: value.start, command: value.command };
}
