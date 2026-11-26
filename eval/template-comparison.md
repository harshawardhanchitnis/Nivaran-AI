# Offline comparison of complaint drafts

Run `npm run eval:drafts`. The runner reads the 12 checked-in synthetic cases and the
historical stage-one JSON files. It makes no network or model calls and writes no results files.

| Check | Observed result |
| --- | --- |
| Basic template on the 12-case corpus | Five drafts from seven eligible drafting cases. Five corpus cases were outside drafting. |
| Required fact stops | Two. A conflicting refund amount and a missing order ID. |
| Unsupported-value flags in completed basic drafts | Zero across the five drafts. |
| Simulated valid optional rewrite | Two helpline cases. Both suggestions rendered with zero unsupported-value flags. |
| Injected provider outage | Both helpline cases retained their saved basic complaint. |
| Injected unsupported amount | Both helpline suggestions were rejected. |
| Paired replay on identical retained facts | Basic template drafted three of five. The historical model-only path drafted four of five. |

The paired cases show a trade-off. The template completed **already complained**, where the
historical draft failed validation. The historical model produced complaints for **clean overdue**
and **missing order ID**, where the template stopped on missing receipt confirmation and order
ID, respectively. Both approaches drafted **conflicting amounts** and **injected instruction**
using those retained final snapshots. The raw conflict stops in the corpus replay because it
uses the expected initial facts before scripted clarification.

The corpus replay supplies normalized oracle facts with synthetic statement labels. It measures
drafting behavior given those inputs. It does not measure extraction, retrieval, routing for the
out-of-scope corpus label, or model quality. The injected responses are deterministic. The linter
checks unsupported values and does not establish whether every prose claim is true. Historical
live results remain unchanged and are not pooled with offline outcomes.
