/** The time of an image's files when SOURCE_DATE_EPOCH does not say another (seconds): 2000-01-01 00:00:00 UTC. */
export const IMAGE_EPOCH: number;
/** The seconds an image's entries are dated: $SOURCE_DATE_EPOCH, else IMAGE_EPOCH. */
export function imageSeconds(): number;
