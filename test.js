const { EvabootTrigger } = require('./trigger.cjs')

const URL_ = 'https://n8n.example.com/webhook/abc123'

function makeCtx({ saved = { id: 'old-1', secret: 'oldsecret', event: 'exportFinished' }, responses }) {
  const calls = []
  const store = { registrations: saved ? { [URL_]: { ...saved } } : {} }
  let i = 0
  const ctx = {
    getNodeWebhookUrl: () => URL_,
    getNodeParameter: () => 'exportFinished',
    getWorkflow: () => ({ name: 'lead-routing' }),
    getWorkflowStaticData: () => store,
    getCredentials: async () => ({ baseUrl: 'https://api.evaboot.com' }),
    getNode: () => ({ name: 'Evaboot Trigger', type: 'evabootTrigger', typeVersion: 1, position: [0, 0], parameters: {} }),
    helpers: {
      httpRequestWithAuthentication: {
        call: async (...args) => {
          const opts = args.length > 1 ? args[1] : args[0]
          calls.push({ method: opts && opts.method, url: opts && opts.url })
          const r = responses[i++] || { statusCode: 200, body: { integration: { id: 'new-1', status: 'active' } } }
          return r
        },
      },
    },
  }
  return { ctx, calls, store }
}

async function run(label, responses) {
  const { ctx, calls, store } = makeCtx({ responses })
  const trigger = new EvabootTrigger()
  let error = null
  try {
    await trigger.webhookMethods.default.create.call(ctx)
  } catch (e) {
    error = e.message
  }
  console.log(label)
  console.log('  calls:', calls.map((c) => (c.method || '?') + ' ' + String(c.url || '').replace('https://api.evaboot.com', '')).join(' -> ') || 'none')
  console.log('  threw:', error || 'no')
  console.log('  saved registration after:', JSON.stringify(store.registrations[URL_] || null))
  return { calls, store }
}

;(async () => {
  console.log('=== case 1: new registration refused (409, another integration owns the URL)')
  await run('   result', [
    { statusCode: 409, body: { error: { message: 'already registered' } } }, // POST new -> taken
    { statusCode: 200, body: {} }, // DELETE old
    { statusCode: 200, body: { integration: { id: 'new-1', status: 'active' } } }, // POST retry
  ])

  console.log('=== case 2: network error while registering')
  await run('   result', [
    { statusCode: 500, body: { error: { message: 'upstream down' } } },
  ])
})()
