export function reviewArgs(directory) {
  return ['exec', '-C', directory, '--sandbox', 'read-only', '-c', 'approval_policy="never"', '--disable', 'hooks', '--json', '-'];
}
