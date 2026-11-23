/**
 * Discord permission bits, transcribed from the official permissions table
 * (https://docs.discord.com/developers/topics/permissions) and checked against the catalog's
 * permission tests.
 *
 * Bitfields are BigInt because permission values exceed Number.MAX_SAFE_INTEGER (bit 52). Discord
 * serializes them as decimal strings.
 */
export const PERMISSION_BITS = {
  CREATE_INSTANT_INVITE: 1n, // 1 << 0
  KICK_MEMBERS: 2n, // 1 << 1
  BAN_MEMBERS: 4n, // 1 << 2
  ADMINISTRATOR: 8n, // 1 << 3
  MANAGE_CHANNELS: 16n, // 1 << 4
  MANAGE_GUILD: 32n, // 1 << 5
  ADD_REACTIONS: 64n, // 1 << 6
  VIEW_AUDIT_LOG: 128n, // 1 << 7
  PRIORITY_SPEAKER: 256n, // 1 << 8
  STREAM: 512n, // 1 << 9
  VIEW_CHANNEL: 1024n, // 1 << 10
  SEND_MESSAGES: 2048n, // 1 << 11
  SEND_TTS_MESSAGES: 4096n, // 1 << 12
  MANAGE_MESSAGES: 8192n, // 1 << 13
  EMBED_LINKS: 16384n, // 1 << 14
  ATTACH_FILES: 32768n, // 1 << 15
  READ_MESSAGE_HISTORY: 65536n, // 1 << 16
  MENTION_EVERYONE: 131072n, // 1 << 17
  USE_EXTERNAL_EMOJIS: 262144n, // 1 << 18
  VIEW_GUILD_INSIGHTS: 524288n, // 1 << 19
  CONNECT: 1048576n, // 1 << 20
  SPEAK: 2097152n, // 1 << 21
  MUTE_MEMBERS: 4194304n, // 1 << 22
  DEAFEN_MEMBERS: 8388608n, // 1 << 23
  MOVE_MEMBERS: 16777216n, // 1 << 24
  USE_VAD: 33554432n, // 1 << 25
  CHANGE_NICKNAME: 67108864n, // 1 << 26
  MANAGE_NICKNAMES: 134217728n, // 1 << 27
  MANAGE_ROLES: 268435456n, // 1 << 28
  MANAGE_WEBHOOKS: 536870912n, // 1 << 29
  MANAGE_GUILD_EXPRESSIONS: 1073741824n, // 1 << 30
  USE_APPLICATION_COMMANDS: 2147483648n, // 1 << 31
  REQUEST_TO_SPEAK: 4294967296n, // 1 << 32
  MANAGE_EVENTS: 8589934592n, // 1 << 33
  MANAGE_THREADS: 17179869184n, // 1 << 34
  CREATE_PUBLIC_THREADS: 34359738368n, // 1 << 35
  CREATE_PRIVATE_THREADS: 68719476736n, // 1 << 36
  USE_EXTERNAL_STICKERS: 137438953472n, // 1 << 37
  SEND_MESSAGES_IN_THREADS: 274877906944n, // 1 << 38
  USE_EMBEDDED_ACTIVITIES: 549755813888n, // 1 << 39
  MODERATE_MEMBERS: 1099511627776n, // 1 << 40
  VIEW_CREATOR_MONETIZATION_ANALYTICS: 2199023255552n, // 1 << 41
  USE_SOUNDBOARD: 4398046511104n, // 1 << 42
  CREATE_GUILD_EXPRESSIONS: 8796093022208n, // 1 << 43
  CREATE_EVENTS: 17592186044416n, // 1 << 44
  USE_EXTERNAL_SOUNDS: 35184372088832n, // 1 << 45
  SEND_VOICE_MESSAGES: 70368744177664n, // 1 << 46
  SET_VOICE_CHANNEL_STATUS: 281474976710656n, // 1 << 48
  SEND_POLLS: 562949953421312n, // 1 << 49
  USE_EXTERNAL_APPS: 1125899906842624n, // 1 << 50
  PIN_MESSAGES: 2251799813685248n, // 1 << 51
  BYPASS_SLOWMODE: 4503599627370496n, // 1 << 52
} as const;

export type PermissionName = keyof typeof PERMISSION_BITS;

/** All permission names in bit order, typed as a non-empty tuple (usable with `z.enum`). */
export const PERMISSION_NAMES = Object.keys(PERMISSION_BITS) as [
  PermissionName,
  ...PermissionName[],
];

/** Parse a decimal permission string (as returned by Discord) into a bitfield. */
export function parsePermissionBits(value: string | undefined | null): bigint {
  if (!value || !/^\d{1,30}$/.test(value)) return 0n;
  return BigInt(value);
}

/** Serialize a bitfield the way Discord expects it (decimal string). */
export function formatPermissionBits(bits: bigint): string {
  return bits.toString(10);
}

/** True when every bit in `required` is present in `have`. ADMINISTRATOR implies everything. */
export function hasPermissions(have: bigint, ...required: bigint[]): boolean {
  if (required.length === 0) return true;
  if ((have & PERMISSION_BITS.ADMINISTRATOR) !== 0n) return true;
  const wanted = required.reduce((acc, bit) => acc | bit, 0n);
  return (have & wanted) === wanted;
}

/** Names of the missing bits, for error messages. */
export function missingPermissionNames(have: bigint, required: bigint[]): PermissionName[] {
  return PERMISSION_NAMES.filter((name) => {
    const bit = PERMISSION_BITS[name];
    return required.includes(bit) && (have & bit) === 0n;
  });
}
