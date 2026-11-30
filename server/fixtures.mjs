export const accounts = {
  'pro-annual': { id: 'pro-annual', label: 'Alex · Pro annual', name: 'Alex', tier: 'pro', contract: 'annual', invoice: 'INV-2041', verified: true },
  'starter-monthly': { id: 'starter-monthly', label: 'Jamie · Starter monthly', name: 'Jamie', tier: 'starter', contract: 'monthly', invoice: 'INV-1058', verified: true },
  unverified: { id: 'unverified', label: 'Riley · Unverified', name: 'Riley', verified: false },
};

export function newSession() {
  return { accountId: 'pro-annual', messages: [], traces: [], pending: null, tickets: [], lastQuestion: '' };
}
