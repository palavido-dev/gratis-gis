// SPDX-License-Identifier: AGPL-3.0-or-later
import { Prisma } from '@prisma/client';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';

import type { AuthUser } from '../auth/auth-sync.service.js';
import { SharingService } from '../items/sharing.service.js';
import { PolicyService } from '../policy/policy.service.js';
import { FormsService } from './forms.service.js';

/**
 * Submit-path behaviour pins for FormsService: the server runs the
 * SAME form-schema validate() the browser runtime does (the
 * one-shared-evaluator promise), rejects schema-version mismatches,
 * and keeps the offline re-drain path idempotent. The paired-layer
 * mirror and the owner notification must only ever fire for
 * accepted first-writes.
 */

const LAYER_ID = '0b8f6a52-6c3e-4a57-9a43-1d2f6f1c0a11';

const SCHEMA = {
  schemaVersion: 1,
  id: 'form-1',
  title: 'Inspection',
  questions: [
    { id: 'name', label: 'Name', type: 'text', required: true },
    {
      id: 'grp',
      label: 'Checks',
      type: 'group',
      repeat: {},
      children: [
        { id: 'result', label: 'Result', type: 'text', required: true },
      ],
    },
  ],
  linkedLayerId: LAYER_ID,
  linkedLayerKey: 'submissions',
};

function makeUser(): AuthUser {
  return {
    id: 'user-1',
    orgId: 'org-1',
    orgSlug: 'org-1',
    username: 'ana',
    email: 'ana@example.com',
    orgRole: 'contributor',
    groupIds: [],
    capabilities: new Set(),
  } as unknown as AuthUser;
}

interface ItemRow {
  id: string;
  type: string;
  orgId: string;
  ownerId: string;
  access: string;
  title: string;
  tags: string[];
  deletedAt: Date | null;
  data: unknown;
}

function makeMocks(opts: {
  formData?: unknown;
  existingSubmission?: { id: string } | null;
  form?: Partial<ItemRow>;
  layer?: Partial<ItemRow> | null;
  shares?: Array<Record<string, unknown>>;
} = {}) {
  const form: ItemRow = {
    id: 'form-1',
    type: 'form',
    orgId: 'org-1',
    ownerId: 'owner-1',
    access: 'org',
    title: 'Inspection',
    tags: [],
    deletedAt: null,
    data: opts.formData ?? SCHEMA,
    ...opts.form,
  };
  const layer: ItemRow | null =
    opts.layer === null
      ? null
      : {
          id: LAYER_ID,
          type: 'data_layer',
          orgId: 'org-1',
          ownerId: 'owner-1',
          access: 'private',
          title: 'Inspection submissions',
          tags: ['form-paired'],
          deletedAt: null,
          data: {},
          ...opts.layer,
        };
  const prisma = {
    item: {
      findFirst: jest.fn(async (args: { where: { id: string } }) => {
        if (args.where.id === 'form-1') return form;
        if (args.where.id === LAYER_ID) return layer;
        return null;
      }),
    },
    itemShare: {
      findMany: jest.fn(async (args: { where: { itemId: string } }) =>
        (opts.shares ?? []).filter((sh) => sh.itemId === args.where.itemId),
      ),
    },
    formSubmission: {
      findFirst: jest.fn(async () => opts.existingSubmission ?? null),
      create: jest.fn(async () => ({ id: 'sub-1' })),
    },
    user: {
      findFirst: jest.fn(async () => ({
        fullName: 'Ana',
        username: 'ana',
        email: 'ana@example.com',
      })),
    },
  };
  const notifications = {
    notify: jest.fn(async () => undefined),
    notifyAddress: jest.fn(async () => undefined),
  };
  const dataLayerFeatures = { insertFeatures: jest.fn(async () => undefined) };
  const dataLayerAttachments = { register: jest.fn(async () => undefined) };
  const sharing = new SharingService(prisma as never, new PolicyService());
  // The form owner as the mirror's re-check sees them: a contributor
  // with no shares, so only the layer's own rules decide.
  const authSync = {
    principalForUserId: jest.fn(async (id: string) => ({
      ...makeUser(),
      id,
      username: id,
    })),
  };
  const service = new FormsService(
    prisma as unknown as ConstructorParameters<typeof FormsService>[0],
    notifications as unknown as ConstructorParameters<typeof FormsService>[1],
    dataLayerFeatures as unknown as ConstructorParameters<typeof FormsService>[2],
    dataLayerAttachments as unknown as ConstructorParameters<typeof FormsService>[3],
    sharing,
    authSync as unknown as ConstructorParameters<typeof FormsService>[5],
  );
  jest
    .spyOn((service as unknown as { log: { warn: () => void } }).log, 'warn')
    .mockImplementation(() => undefined);
  return { service, prisma, notifications, dataLayerFeatures };
}

/** Let the fire-and-forget notify / mirror promises settle. */
async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

const VALID_DTO = {
  clientId: 'client-000001',
  schemaVersion: 1,
  response: { name: 'Ana', grp: [{ result: 'ok' }] },
  capturedAt: '2026-07-25T12:00:00.000Z',
};

describe('FormsService.submit', () => {
  it('accepts a valid submission and mirrors it to the paired layer', async () => {
    const m = makeMocks();
    const result = await m.service.submit('form-1', makeUser(), VALID_DTO);
    expect(result).toEqual({ id: 'sub-1', created: true });
    expect(m.prisma.formSubmission.create).toHaveBeenCalledTimes(1);
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).toHaveBeenCalled();
    expect(m.notifications.notify).toHaveBeenCalled();
  });

  it('treats the loser of a duplicate-submit race as a re-drain and sends nothing', async () => {
    const m = makeMocks();
    // First lookup: nothing yet. Insert: unique violation because the
    // other request just wrote the row. Second lookup: the winner.
    m.prisma.formSubmission.findFirst
      .mockImplementationOnce(async () => null)
      .mockImplementationOnce(async () => ({ id: 'sub-winner' }) as never);
    m.prisma.formSubmission.create.mockImplementationOnce(async () => {
      throw new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'test',
      });
    });
    const result = await m.service.submit('form-1', makeUser(), VALID_DTO);
    expect(result).toEqual({ id: 'sub-winner', created: false });
    await flush();
    expect(m.notifications.notify).not.toHaveBeenCalled();
    expect(m.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
  });

  it('rejects an invalid submission with a 400 listing field errors', async () => {
    const m = makeMocks();
    const dto = {
      ...VALID_DTO,
      // Missing required top-level `name`; empty required child in
      // the repeat instance.
      response: { grp: [{}] },
    };
    let caught: unknown = null;
    try {
      await m.service.submit('form-1', makeUser(), dto);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(BadRequestException);
    const body = (caught as BadRequestException).getResponse() as {
      message: string;
      fieldErrors: Array<{ questionId: string; message: string }>;
    };
    expect(body.message).toContain('name');
    expect(body.message).toContain('grp[0].result');
    expect(body.fieldErrors).toEqual([
      { questionId: 'name', message: 'This field is required.' },
      { questionId: 'grp[0].result', message: 'This field is required.' },
    ]);
    // Nothing stored, nothing mirrored, nobody notified.
    expect(m.prisma.formSubmission.create).not.toHaveBeenCalled();
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
    expect(m.notifications.notify).not.toHaveBeenCalled();
  });

  it('rejects a schema-version mismatch with a clear message', async () => {
    const m = makeMocks();
    const dto = { ...VALID_DTO, schemaVersion: 2 };
    await expect(m.service.submit('form-1', makeUser(), dto)).rejects.toThrow(
      /captured against schema version 2[\s\S]*current schema version is 1/,
    );
    expect(m.prisma.formSubmission.create).not.toHaveBeenCalled();
  });

  it('rejects submissions to a form without a usable schema', async () => {
    const m = makeMocks({ formData: { note: 'not a schema' } });
    await expect(
      m.service.submit('form-1', makeUser(), VALID_DTO),
    ).rejects.toThrow(/no saved schema/);
  });

  it('short-circuits a re-drained clientId without re-validating', async () => {
    // The row is already durably stored; re-validating against a
    // possibly-evolved schema would wedge the offline outbox in a
    // permanent retry loop. Send a response that would FAIL
    // validation to prove validation is skipped on this path.
    const m = makeMocks({ existingSubmission: { id: 'sub-existing' } });
    const dto = { ...VALID_DTO, response: {} };
    const result = await m.service.submit('form-1', makeUser(), dto);
    expect(result).toEqual({ id: 'sub-existing', created: false });
    expect(m.prisma.formSubmission.create).not.toHaveBeenCalled();
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
    expect(m.notifications.notify).not.toHaveBeenCalled();
  });
});

describe('FormsService.submit access', () => {
  const expired = new Date(Date.now() - 60_000);
  const future = new Date(Date.now() + 60 * 60_000);

  it('refuses a submission to a form in the trash', async () => {
    const m = makeMocks({ form: { deletedAt: new Date() } });
    await expect(m.service.submit('form-1', makeUser(), VALID_DTO)).rejects.toThrow(
      /Form not found/,
    );
    expect(m.prisma.formSubmission.create).not.toHaveBeenCalled();
  });

  it('refuses a private form when the only share has expired', async () => {
    const m = makeMocks({
      form: { access: 'private' },
      shares: [
        {
          itemId: 'form-1',
          principalType: 'user',
          principalId: 'user-1',
          permission: 'view',
          expiresAt: expired,
        },
      ],
    });
    await expect(m.service.submit('form-1', makeUser(), VALID_DTO)).rejects.toThrow(
      /do not have access/,
    );
    expect(m.prisma.formSubmission.create).not.toHaveBeenCalled();
  });

  it('accepts a private form with a live share', async () => {
    const m = makeMocks({
      form: { access: 'private' },
      shares: [
        {
          itemId: 'form-1',
          principalType: 'user',
          principalId: 'user-1',
          permission: 'view',
          expiresAt: future,
        },
      ],
    });
    await expect(m.service.submit('form-1', makeUser(), VALID_DTO)).resolves.toEqual({
      id: 'sub-1',
      created: true,
    });
  });
});

describe('FormsService.submit cleaning', () => {
  const schema = {
    schemaVersion: 1,
    id: 'form-1',
    title: 'Visibility',
    questions: [
      { id: 'kind', label: 'Kind', type: 'text' },
      {
        id: 'detail',
        label: 'Detail',
        type: 'text',
        pattern: '[0-9]+',
        visibleIf: {
          op: 'eq',
          left: { ref: 'kind' },
          right: { value: 'other' },
        },
      },
      {
        id: 'grp',
        label: 'Checks',
        type: 'group',
        repeat: {},
        children: [{ id: 'result', label: 'Result', type: 'text' }],
      },
    ],
    linkedLayerId: LAYER_ID,
  };

  it('drops hidden answers before storing and mirroring, and keeps unknown keys apart', async () => {
    const m = makeMocks({ formData: schema });
    await m.service.submit('form-1', makeUser(), {
      ...VALID_DTO,
      response: {
        kind: 'tree',
        // Hidden (kind is not "other") and would fail its pattern.
        detail: 'not a number',
        injected: '<script>',
        grp: [{ result: 'ok', extra: 'x' }],
      },
    });
    const stored = (
      m.prisma.formSubmission.create.mock.calls[0] as unknown as [
        { data: { response: Record<string, unknown> } },
      ]
    )[0].data.response;
    // Hidden answers drop. Keys the form never had are kept as plain
    // text under the reserved key, not as answers.
    expect(stored).toEqual({
      kind: 'tree',
      grp: [{ result: 'ok' }],
      __retained: {
        unrecognized: { injected: '<script>', 'grp[0].extra': 'x' },
      },
    });
    await flush();
    const props = (
      m.dataLayerFeatures.insertFeatures.mock.calls[0] as unknown as [
        string,
        string,
        Array<{ properties: Record<string, unknown> }>,
      ]
    )[2][0]!.properties;
    expect(props).not.toHaveProperty('detail');
    expect(props).not.toHaveProperty('injected');
    expect(props).not.toHaveProperty('__retained');
  });

  it('keeps the answer to a question removed since capture, as sent', async () => {
    const m = makeMocks({ formData: { ...schema, retiredQuestionIds: ['notes'] } });
    await m.service.submit('form-1', makeUser(), {
      ...VALID_DTO,
      response: { kind: 'tree', notes: 'seen at dusk' },
    });
    const stored = (
      m.prisma.formSubmission.create.mock.calls[0] as unknown as [
        { data: { response: Record<string, unknown> } },
      ]
    )[0].data.response;
    expect(stored).toEqual({
      kind: 'tree',
      __retained: { removed: { notes: 'seen at dusk' } },
    });
  });
});

describe('FormsService.submit verified attachment keys', () => {
  // Finding 10-2: the mirror repair pass trusts only keys submit
  // checked against the submitter's upload grants.
  it('records only the keys the submitter was issued', async () => {
    const schema = {
      schemaVersion: 1,
      id: 'form-1',
      title: 'Photos',
      questions: [{ id: 'pics', label: 'Pics', type: 'photo', maxCount: 3 }],
      linkedLayerId: LAYER_ID,
    };
    const m = makeMocks({ formData: schema });
    const grants = jest.fn(async () => [{ key: 'feature-attachment/mine' }]);
    Object.assign(m.prisma, { storageUploadGrant: { findMany: grants } });
    const pic = (key: string) => ({
      name: 'p.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: 1,
      url: `/x/${key}`,
      key,
    });
    await m.service.submit('form-1', makeUser(), {
      ...VALID_DTO,
      response: { pics: [pic('feature-attachment/mine'), pic('feature-attachment/someone-elses')] },
    });
    expect(grants).toHaveBeenCalledWith({
      where: {
        userId: 'user-1',
        key: { in: ['feature-attachment/mine', 'feature-attachment/someone-elses'] },
      },
      select: { key: true },
    });
    const data = (
      m.prisma.formSubmission.create.mock.calls[0] as unknown as [
        { data: { verifiedAttachmentKeys: string[] } },
      ]
    )[0].data;
    expect(data.verifiedAttachmentKeys).toEqual(['feature-attachment/mine']);
    await flush();
  });
});

describe('FormsService mirror target re-check', () => {
  it('does not write into a layer in another org', async () => {
    const m = makeMocks({ layer: { orgId: 'org-2' } });
    await m.service.submit('form-1', makeUser(), VALID_DTO);
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
  });

  it('does not write into a trashed or non-layer target', async () => {
    const trashed = makeMocks({ layer: { deletedAt: new Date() } });
    await trashed.service.submit('form-1', makeUser(), VALID_DTO);
    const notLayer = makeMocks({ layer: { type: 'map' } });
    await notLayer.service.submit('form-1', makeUser(), VALID_DTO);
    await flush();
    expect(trashed.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
    expect(notLayer.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
  });

  it('does not write into a linked layer the form owner cannot edit', async () => {
    const m = makeMocks({
      layer: { tags: [], ownerId: 'someone-else', access: 'org' },
    });
    await m.service.submit('form-1', makeUser(), VALID_DTO);
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
  });

  it('writes into a linked layer the form owner can edit', async () => {
    const m = makeMocks({
      layer: { tags: [], ownerId: 'someone-else', access: 'org' },
      shares: [
        {
          itemId: LAYER_ID,
          principalType: 'user',
          principalId: 'owner-1',
          permission: 'edit',
          expiresAt: null,
        },
      ],
    });
    await m.service.submit('form-1', makeUser(), VALID_DTO);
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).toHaveBeenCalled();
  });

  it('does not write into a form-paired layer after the form owner lost edit on it', async () => {
    // B had edit on A's paired layer, linked their own form to it, and
    // A then revoked the share. The layer still carries the tag.
    const m = makeMocks({
      form: { ownerId: 'user-b' },
      layer: { ownerId: 'user-a', tags: ['form-paired'], access: 'private' },
      shares: [],
    });
    await m.service.submit('form-1', makeUser(), VALID_DTO);
    await flush();
    expect(m.dataLayerFeatures.insertFeatures).not.toHaveBeenCalled();
  });
});

describe('FormsService access by organization', () => {
  it('answers not found for a form of another org, the same as an unknown form', async () => {
    const m = makeMocks({ form: { orgId: 'org-2', access: 'public' } });
    const unknown = await m.service.count('no-such-form', makeUser()).catch((e: unknown) => e);
    for (const call of [
      () => m.service.submit('form-1', makeUser(), VALID_DTO),
      () => m.service.list('form-1', makeUser()),
      () => m.service.count('form-1', makeUser()),
      () => m.service.submissionPdf('form-1', 'sub-1', makeUser()),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotFoundException);
      expect((err as NotFoundException).getResponse()).toEqual(
        (unknown as NotFoundException).getResponse(),
      );
    }
  });

  it('keeps 403 for a member of the form org without access to it', async () => {
    const m = makeMocks({ form: { access: 'private' } });
    await expect(m.service.submit('form-1', makeUser(), VALID_DTO)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('keeps 403 for a member who can read the form but does not own it', async () => {
    const m = makeMocks();
    await expect(m.service.count('form-1', makeUser())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

describe('FormsService.submissionPdf', () => {
  const owner = () => ({ ...makeUser(), id: 'owner-1' }) as AuthUser;
  const make = (response: unknown) => {
    const m = makeMocks();
    m.prisma.formSubmission.findFirst.mockImplementation(
      (async () => ({ id: 'sub-1', response, capturedAt: new Date(0) })) as never,
    );
    return m;
  };

  it('returns a PDF for text the font can draw', async () => {
    const out = await make({ name: 'Café' }).service.submissionPdf('form-1', 'sub-1', owner());
    expect(out.bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('answers 422 with the characters it cannot draw, not a receipt with question marks', async () => {
    const err = await make({ name: '東京' })
      .service.submissionPdf('form-1', 'sub-1', owner())
      .catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableEntityException);
    expect(err.getResponse()).toMatchObject({
      code: 'receipt_text_unsupported',
      characters: ['東 U+6771', '京 U+4EAC'],
    });
  });
});

describe('FormsService.keptFile', () => {
  const ORG1 = '11111111-1111-4111-8111-111111111111';
  const ORG2 = '22222222-2222-4222-8222-222222222222';
  const KEY = `feature-attachment/o/${ORG1}/photo-1.jpg`;
  const OTHER_ORG_KEY = `feature-attachment/o/${ORG2}/photo-2.jpg`;
  const descriptor = (key: string) => ({
    name: 'p.jpg',
    mimeType: 'image/jpeg',
    sizeBytes: 10,
    url: 'u',
    key,
  });
  const stored = (over: Record<string, unknown> = {}) => ({
    response: { __retained: { removed: { photo: [descriptor(KEY)] } } },
    verifiedAttachmentKeys: [KEY],
    ...over,
  });
  const owner = (): AuthUser => ({ ...makeUser(), id: 'owner-1', orgId: ORG1 }) as AuthUser;
  const admin = (): AuthUser =>
    ({ ...makeUser(), id: 'admin-1', orgId: ORG1, orgRole: 'admin' }) as AuthUser;
  const reader = (): AuthUser => ({ ...makeUser(), orgId: ORG1 }) as AuthUser;
  const make = (sub: unknown = stored()) => {
    const m = makeMocks({ form: { orgId: ORG1 } });
    m.prisma.formSubmission.findFirst.mockImplementation((async () => sub) as never);
    return m;
  };

  it('opens a kept file for the form owner and for an org admin', async () => {
    for (const who of [owner(), admin()]) {
      const got = await make().service.keptFile('form-1', 'sub-1', KEY, who);
      expect(got).toMatchObject({ storageKey: KEY, fileName: 'p.jpg', orgId: ORG1 });
    }
  });

  it('refuses someone who can only read the form or the layer', async () => {
    await expect(make().service.keptFile('form-1', 'sub-1', KEY, reader())).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('answers not found for a person in another organization', async () => {
    const other = { ...admin(), orgId: ORG2 } as AuthUser;
    await expect(make().service.keptFile('form-1', 'sub-1', KEY, other)).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a key the response names but the server never verified', async () => {
    const m = make(stored({ verifiedAttachmentKeys: [] }));
    await expect(m.service.keptFile('form-1', 'sub-1', KEY, owner())).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a made-up response that names a file from another organization', async () => {
    const m = make({
      response: { __retained: { removed: { photo: [descriptor(OTHER_ORG_KEY)] } } },
      verifiedAttachmentKeys: [OTHER_ORG_KEY],
    });
    await expect(m.service.keptFile('form-1', 'sub-1', OTHER_ORG_KEY, owner())).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('refuses a key that is not among the kept answers, or only in plain text', async () => {
    const asText = make({
      response: { __retained: { unrecognized: { photo: JSON.stringify([descriptor(KEY)]) } } },
      verifiedAttachmentKeys: [KEY],
    });
    await expect(asText.service.keptFile('form-1', 'sub-1', KEY, owner())).rejects.toBeInstanceOf(
      NotFoundException,
    );
    await expect(
      make().service.keptFile('form-1', 'sub-1', `feature-attachment/o/${ORG1}/other.jpg`, owner()),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
