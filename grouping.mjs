// These are the Chrome sentinel values for an ungrouped, unsplit tab.
const NO_GROUP = -1;
const NO_SPLIT = -1;

export function hostnameOf(url) {
  if (typeof url !== 'string') return null;
  try {
    const { protocol, hostname } = new URL(url);
    return (protocol === 'http:' || protocol === 'https:') && hostname ? hostname : null;
  } catch {
    return null;
  }
}

export function isEligible(tab) {
  return tab?.groupId === NO_GROUP && tab.pinned === false &&
    // Chrome can group both members when asked to group just one split tab.
    (tab.splitViewId === undefined || tab.splitViewId === NO_SPLIT);
}

export function soleSameHostGroup(tab, tabsInWindow) {
  const hostname = hostnameOf(tab.url);
  if (!isEligible(tab) || hostname === null) return null;

  const groups = new Map();
  for (const member of tabsInWindow) {
    if (member.windowId !== tab.windowId || !Number.isInteger(member.groupId) || member.groupId < 0) continue;
    groups.set(member.groupId, (groups.get(member.groupId) ?? true) && hostnameOf(member.url) === hostname);
  }
  let match = null;
  for (const [groupId, matches] of groups) {
    if (!matches) continue;
    if (match !== null) return null;
    match = groupId;
  }
  return match;
}
