# Rider enrichment from a data PR

## For Dot

Open a non-draft PR against `staging` adding exactly one UTF-8 file named `rider-batches/dot-<unique-id>.json`. Use a new branch from current staging. The filename must match `batchId`. Use only public evidence. The repository and workflow summaries are public.

```json
{
  "batchId": "dot-example",
  "riders": [
    {
      "slug": "sample-rider-skateboarding",
      "canonicalName": "Sample Rider",
      "primarySport": "skateboarding",
      "contestHistory": [
        {
          "contest": "Example Men's Skateboard Street Best Trick",
          "year": 2025,
          "placementNumber": 2,
          "publisher": "X Games",
          "sourceUrl": "https://www.xgames.com/events/example/"
        }
      ]
    }
  ]
}
```

The example is fictional. Check the exact name, sport, claim status, history and highlights on both public rider APIs. Use final placements only. Cite an event or athlete page from an allowed publisher in `policy.js`. Explain the evidence for each row in the PR body, including why similar entries are different. Keep qualifiers, ambiguous ranks, film credits and other leads out of the batch. Limit: 15 riders, 30 results, 32 KiB. Return the PR link to the editor. Do not merge the data PR or approve deployments.

## For the editor

1. On `master`, open Actions > Rider enrichment > Run workflow. Enter the PR number. Use `preview` first. Enable Best Trick only for a separately scored discipline. The runner reads the JSON at the PR head, never checks out submission code, and compares a staging database dry run with public profiles. The production list is a projection from the public API.
2. Review the sources and projected additions. `staging` applies and verifies staging only. `promote` runs the staging step and requests production approval if there are live additions. Use the same PR head and Best Trick setting for both. Staging and production have different rider IDs.
3. Check the run summary, including PR head, batch hash and additions. Approve the production environment only for the reviewed run. The server checks the staging receipt, API, identities and projected additions again, runs a fresh production database preview, applies transactionally and checks for an empty replay. Proof expires after 24 hours.
4. Confirm the public results and close the data PR with the run link. If verification fails, check both profiles before retrying. A write can succeed before a network failure. A batch already on staging without a matching receipt requires manual review. Reverting code does not undo editorial changes.

## Operations

Each environment has its own `RIDER_IMPORT_KEY` restricted to `master`. Production requires owner review with bypass disabled. The EC2 authorized keys use `restrict` and fixed commands invoking `/bin/bash /home/ubuntu/.trickbook-rider/current/scripts/rider-batch/forced.sh` with either `staging` or `production`. The launcher pins Node and serializes imports. Database settings stay on EC2. Keep the release and sibling `proofs` directory private.

The installed release is independent of app deployments. To update, extract the reviewed LF checkout's `package.json`, lockfile, `db.js`, importer CLI, two editorial rider modules and `scripts/rider-batch` into a new release. Run `npm ci --omit=dev --ignore-scripts`, check the pinned Node path, then switch `current` under the import lock. Verify `health` and a known duplicate in `preview`. Revoke access by removing the corresponding forced key on EC2 and deleting its environment secret.
