# Evaboot n8n trigger: a failed webhook registration deletes the working one

A reproducible defect in `n8n-nodes-evaboot` with a fix and a test.

## The gap

`EvabootTrigger.webhookMethods.default.create()` deletes the destination this node saved before
it registers the new one:

```ts
const saved = registrations(this)[url];
if (saved) {
  await evabootRequest(this, 'DELETE', `${saved.id}/`);
  delete registrations(this)[url];
}
const response = await evabootRequest(this, 'POST', '', body);
```

If that `POST` is refused (409 because another integration owns the URL) or fails (network, 5xx),
the workflow is left with no webhook at all: the old destination is gone, no new one exists, and
Evaboot stops sending export and email-job events until someone reactivates the workflow. The
node's own error message tells the user to delete the conflicting integration and reactivate,
which cannot restore the events that were missed.

## Evidence

`test.js` runs the real `create()` method with a stubbed n8n context and two scripted API
outcomes. Unpatched:

```
=== case 1: new registration refused (409, another integration owns the URL)
  threw: Evaboot could not register the webhook
  saved registration after: null

=== case 2: network error while registering
  threw: Evaboot could not register the webhook
  saved registration after: null
```

With the patch:

```
=== case 1: new registration refused (409, another integration owns the URL)
  threw: no
  saved registration after: {"id":"new-1",...}

=== case 2: network error while registering
  threw: Evaboot could not register the webhook
  saved registration after: {"id":"old-1","secret":"oldsecret","event":"exportFinished"}
```

Case 1 is the expected retry path: the saved row is the one holding the URL, so it is dropped and
the registration retried once. Case 2 is the fix: a failure that the saved row did not cause now
leaves it in place.

## The fix

Register first, keep the saved destination, and only delete it when the server says the URL is
taken by the row this node saved (`409`, or a `200` returning that same id / `scope_unchanged`).
After the delete it retries once. Everything else fails without touching the working webhook.

```diff
diff --git a/nodes/Evaboot/EvabootTrigger.node.ts b/nodes/Evaboot/EvabootTrigger.node.ts
index 6ebfc39..97f2724 100644
--- a/nodes/Evaboot/EvabootTrigger.node.ts
+++ b/nodes/Evaboot/EvabootTrigger.node.ts
@@ -121,13 +121,7 @@ export class EvabootTrigger implements INodeType {
 			async create(this: IHookFunctions): Promise<boolean> {
 				const url = this.getNodeWebhookUrl('default') as string;
 				const event = this.getNodeParameter('event') as string;
-				// Evaboot returns an existing destination for the same URL unchanged, with its
-				// old secret and status. Remove the one this node saved so a fresh row is created.
 				const saved = registrations(this)[url];
-				if (saved) {
-					await evabootRequest(this, 'DELETE', `${saved.id}/`);
-					delete registrations(this)[url];
-				}
 				const secret = randomString(40);
 				const body: IDataObject = {
 					type: 'n8n',
@@ -139,14 +133,35 @@ export class EvabootTrigger implements INodeType {
 					kind: KINDS[event],
 					label: `n8n: ${this.getWorkflow().name ?? 'workflow'}`,
 				};
-				const response = await evabootRequest(this, 'POST', '', body);
+				const register = async () => evabootRequest(this, 'POST', '', body);
+				const isTaken = (res: Awaited<ReturnType<typeof register>>) => {
+					const row = res.body.integration as IDataObject | undefined;
+					return (
+						res.statusCode === 409 ||
+						(res.statusCode === 200 &&
+							(res.body.scope_unchanged === true || !row || row.status !== 'active'))
+					);
+				};
+				// Register first and keep the destination this node already saved. Deleting it
+				// up front means a refused registration leaves the workflow with no webhook at
+				// all. Only the row that holds this URL can be the one blocking us, so drop it
+				// and retry once when the server says the URL is taken or hands back the old row.
+				let response = await register();
+				const blockedBySaved =
+					saved &&
+					(response.statusCode === 409 ||
+						(response.statusCode === 200 &&
+							((response.body.integration as IDataObject | undefined)?.id === saved.id ||
+								response.body.scope_unchanged === true)));
+				if (blockedBySaved) {
+					await evabootRequest(this, 'DELETE', `${saved.id}/`);
+					delete registrations(this)[url];
+					response = await register();
+				}
 				const integration = response.body.integration as IDataObject | undefined;
 				// 409, a different scope, or an inactive row: a destination this node did not
 				// save already uses the URL, and Evaboot will not replace it.
-				const taken =
-					response.statusCode === 409 ||
-					(response.statusCode === 200 &&
-						(response.body.scope_unchanged === true || integration?.status !== 'active'));
+				const taken = isTaken(response);
 				if (response.statusCode !== 200 || !integration || taken) {
 					throw new NodeApiError(this.getNode(), response.body as never, {
 						message: 'Evaboot could not register the webhook',

```

## How to run

```bash
git clone https://github.com/evaboot-team/n8n-nodes-evaboot && cd n8n-nodes-evaboot
git apply trigger-create.patch
npx esbuild nodes/Evaboot/EvabootTrigger.node.ts --bundle --external:n8n-workflow \
  --format=cjs --platform=node --outfile=/tmp/trigger.cjs
node test.js
```

`test.js` needs a local `node_modules/n8n-workflow` stub exporting `NodeApiError`,
`NodeConnectionTypes` and `randomString`; it is in the repository next to this file.

## Limits

- Verified against a stubbed HTTP helper, not a live Evaboot account. The call sequence and the
  static-data outcome are the real code paths; the server responses are scripted.
- The retry still has a small window: if the second `POST` fails after the delete, the workflow
  is left without a destination. Closing that fully needs the API to accept an update-in-place,
  which is a server change.
- The trigger compares the webhook secret with `!==`, which is not constant time. Not touched here.
