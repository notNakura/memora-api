// Calendar day where the students live (UTC−4 all year). The phone counts days with its own clock, but it only sends
// moments in UTC and never its zone.
const OFFSET_HOURS = 4;

/** YYYY-MM-DD. */
export const localDay = (at: Date) => new Date(at.getTime() - OFFSET_HOURS * 3_600_000).toISOString().slice(0, 10);

/** Days as whole numbers, to count between them. */
export const dayNumber = (day: string) => Math.round(Date.parse(day) / 86_400_000);
export const today = () => dayNumber(localDay(new Date()));

/** SQL: day number of a DATE, and of the local day of a TIMESTAMP in UTC. */
export const dayNumberOf = (date: string) => `(${date} - DATE '1970-01-01')`;
export const localDayNumberOf = (moment: string) => dayNumberOf(`(${moment} - INTERVAL '${OFFSET_HOURS} hours')::date`);
