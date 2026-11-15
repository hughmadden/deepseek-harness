import { describe, expect, it } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import { remoteErrorOf, remoteMethods } from '@deepseek-ai/dsh-typert-protocol'
import { accountRef, attemptId } from '@deepseek-ai/dsh-llm-pi-ai/account-ids'
import ModelAccountsController from '../src/model-accounts.ts'

const ATTEMPT_UUID = '11111111-1111-4111-8111-111111111111'
const PROMPT_UUID = '22222222-2222-4222-8222-222222222222'

const VIEW = {
  accountRef: accountRef('openai-codex'),
  catalogProvider: 'openai-codex',
  displayLabel: 'u***@example.com',
  status: 'authorized' as const,
  routeId: 'openai-codex',
  boundRoutes: ['openai-codex'],
}

const ATTEMPT = {
  attemptId: attemptId(ATTEMPT_UUID),
  accountRef: accountRef('openai-codex'),
  catalogProvider: 'openai-codex',
  phase: 'waiting' as const,
  notices: [{ message: 'Continue in your browser', url: 'https://auth.example' }],
}

/** Host account service fixture: records calls and can fail with a coded refusal. */
class FakeAccounts extends Service {
  /** The instance the last boot mounted, so assertions need no service-store cast. */
  static latest: FakeAccounts | undefined
  readonly calls: string[] = []
  failure: unknown
  constructor(ctx: Context) {
    super(ctx, 'modelAccounts')
    FakeAccounts.latest = this
  }

  async list(): Promise<unknown> {
    this.calls.push('list')
    return [VIEW]
  }

  async startLogin(request: unknown): Promise<unknown> {
    this.calls.push(`startLogin:${JSON.stringify(request)}`)
    if (this.failure !== undefined) throw this.failure
    return ATTEMPT
  }

  async answerPrompt(attemptId: string, promptId: string, answer: string): Promise<void> {
    this.calls.push(`answerPrompt:${attemptId}:${promptId}:${answer}`)
    if (this.failure !== undefined) throw this.failure
  }

  async cancelLogin(attemptId: string): Promise<void> {
    this.calls.push(`cancelLogin:${attemptId}`)
    if (this.failure !== undefined) throw this.failure
  }

  async logout(accountRef: string): Promise<void> {
    this.calls.push(`logout:${accountRef}`)
    if (this.failure !== undefined) throw this.failure
  }

  async * watch(): AsyncIterable<unknown> {
    yield [VIEW]
  }

  async * watchAttempt(attemptId: string): AsyncIterable<unknown> {
    if (this.failure !== undefined) throw this.failure
    yield { ...ATTEMPT, attemptId }
  }
}

/** Boot the controller over a fake account service. */
async function boot(): Promise<{ ctx: Context; controller: ModelAccountsController; fake: FakeAccounts }> {
  const ctx = new Context()
  await ctx.plugin(FakeAccounts)
  await ctx.plugin(ModelAccountsController)
  const fake = FakeAccounts.latest
  if (fake === undefined) throw new Error('the fake account service did not mount')
  return { ctx, controller: ctx.modelAccountsController, fake }
}

/** Collect an async iterable into an array. */
async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of iterable) values.push(value)
  return values
}

describe('the model accounts Remote namespace a configuration surface calls', () => {
  it('publishes one namespace and only account operations — never a credential read', async () => {
    const { controller } = await boot()

    const binding = controller.typertRemote

    expect(binding.serviceKey).toBe('modelAccountsController')
    expect(binding.namespace).toBe('modelAccounts')
    expect(remoteMethods(controller).map(entry => entry.method).sort()).toEqual([
      'answerPrompt', 'cancelLogin', 'list', 'logout', 'startLogin', 'watch', 'watchAttempt',
    ])
  })

  it('delegates the account operations to the mounted host service', async () => {
    const { controller, fake } = await boot()

    await expect(controller.list()).resolves.toEqual([VIEW])
    await expect(controller.startLogin({ catalogProvider: 'openai-codex' })).resolves.toEqual(ATTEMPT)
    await controller.answerPrompt(ATTEMPT_UUID, PROMPT_UUID, 'browser')
    await controller.cancelLogin(ATTEMPT_UUID)
    await controller.logout('openai-codex')

    expect(fake.calls).toEqual([
      'list',
      'startLogin:{"catalogProvider":"openai-codex"}',
      `answerPrompt:${ATTEMPT_UUID}:${PROMPT_UUID}:browser`,
      `cancelLogin:${ATTEMPT_UUID}`,
      'logout:openai-codex',
    ])
  })

  it('streams the account list and one attempt through the host service', async () => {
    const { controller } = await boot()
    const signal = new AbortController().signal

    await expect(collect(controller.watch(signal))).resolves.toEqual([[VIEW]])
    await expect(collect(controller.watchAttempt(ATTEMPT_UUID, signal)))
      .resolves.toEqual([ATTEMPT])
  })

  it('reports an actionable unavailable code while no account service is mounted', async () => {
    const ctx = new Context()
    await ctx.plugin(ModelAccountsController)

    for (const call of [
      () => ctx.modelAccountsController.list(),
      () => ctx.modelAccountsController.startLogin({ catalogProvider: 'openai-codex' }),
      () => ctx.modelAccountsController.logout('openai-codex'),
      () => collect(ctx.modelAccountsController.watch(new AbortController().signal)),
    ]) {
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({ code: 'model-account/unavailable' })
    }
  })

  it('refuses a malformed request before touching the host service', async () => {
    const { controller, fake } = await boot()

    for (const call of [
      () => controller.startLogin({ catalogProvider: '' }),
      () => controller.answerPrompt(ATTEMPT_UUID, PROMPT_UUID, 'x'.repeat(9_000)),
      // A wire identity outside its grammar is a bad request, not a lookup.
      () => controller.cancelLogin('attempt-1'),
      () => controller.logout('Bad_Ref'),
      () => controller.logout(''),
    ]) {
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({ code: 'gateway/bad-request' })
    }
    expect(fake.calls).toEqual([])
  })

  it('maps the account service failure codes to this namespace vocabulary', async () => {
    const { controller, fake } = await boot()
    const failures: Array<[string, () => Promise<unknown>]> = [
      ['UNKNOWN_ACCOUNT', () => controller.logout('openai-codex')],
      ['UNKNOWN_ATTEMPT', () => controller.cancelLogin(ATTEMPT_UUID)],
      ['IN_USE', () => controller.logout('openai-codex')],
      ['STALE_PROMPT', () => controller.answerPrompt(ATTEMPT_UUID, PROMPT_UUID, 'answer')],
      ['ACCOUNT_CHANGED', () => controller.startLogin({ catalogProvider: 'openai-codex' })],
      ['ACCOUNT_SIGNED_OUT', () => controller.startLogin({ catalogProvider: 'openai-codex' })],
    ]
    for (const [serviceCode, call] of failures) {
      fake.failure = Object.assign(new Error('refused by the account service'), { code: serviceCode })
      const failure = await call().catch((error: unknown) => error)
      expect(remoteErrorOf(failure)).toMatchObject({
        code: {
          UNKNOWN_ACCOUNT: 'model-account/unknown-account',
          UNKNOWN_ATTEMPT: 'model-account/unknown-attempt',
          IN_USE: 'model-account/in-use',
          STALE_PROMPT: 'model-account/stale-prompt',
          ACCOUNT_CHANGED: 'model-account/account-changed',
          ACCOUNT_SIGNED_OUT: 'model-account/signed-out',
        }[serviceCode],
      })
    }
    fake.failure = undefined
  })

  it('never relays upstream provider or store text over Remote', async () => {
    const { controller, fake } = await boot()
    const sentinel = 'sk-SENTINEL-DO-NOT-LEAK'
    fake.failure = Object.assign(new Error(`provider login exploded: ${sentinel}`), {
      code: 'SOMETHING_NEW',
      cause: new Error(`store rejected payload ${sentinel}`),
    })

    const failure = await controller.startLogin({ catalogProvider: 'openai-codex' }).catch((error: unknown) => error)

    expect(remoteErrorOf(failure)).toMatchObject({ code: 'model-account/rejected' })
    expect(JSON.stringify(remoteErrorOf(failure))).not.toContain(sentinel)
    // A known failure code gets fixed Host-authored copy as well.
    fake.failure = Object.assign(new Error(`parser saw ${sentinel}`), { code: 'UNKNOWN_ACCOUNT' })
    const known = await controller.logout('openai-codex').catch((error: unknown) => error)
    expect(remoteErrorOf(known)).toMatchObject({
      code: 'model-account/unknown-account',
      message: 'no account matches this account reference',
    })
    expect(JSON.stringify(remoteErrorOf(known))).not.toContain(sentinel)
  })
})
