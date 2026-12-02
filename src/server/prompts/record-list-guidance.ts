export const RECORD_LIST_GUIDANCE = `RECORD LISTS:
- For a regular query that lists individual records using dimensions, set "ungrouped": true. This keeps a row for each matching record, even when the requested values are identical.
- Select only the requested fields. Do not add a record ID to keep rows separate. Sort only by selected fields.
- Use this rule only when the selected, filtered, and sorted fields are dimensions of the listed record's cube.
- Put date constraints that only filter rows in "filters": "inDateRange" for a range, "beforeDate" or "afterDate" for a one-sided limit. Both compare strictly with the start of the given date, so "through October 31" is "beforeDate" with November 1. A "timeDimensions" entry would also return a time field in ungrouped mode.
- For distinct values, grouped breakdowns, counts, other aggregates, filters on measures, or queries that use multiple cubes, omit "ungrouped".
- Example: "List every employee with their name and title." → {"dimensions":["Employees.name","Employees.title"],"ungrouped":true}`
