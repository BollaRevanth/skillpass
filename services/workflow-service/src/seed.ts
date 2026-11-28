import { createDatabaseRepository } from './repositories/database.repository.js';
import { hashPassword } from './services/auth.service.js';
import type { UserRole } from './generated/prisma/client.js';

const demoDomain = '@skillpass.test';
const districtId = 'demo-district';
const accounts: [name: string, localPart: string, role: UserRole, district: string | null][] = [
  ['Demo Training Centre', 'centre', 'centre', districtId],
  ['District Officer One', 'district1', 'district_officer', districtId],
  ['District Officer Two', 'district2', 'district_officer', districtId],
  ['District Officer Three', 'district3', 'district_officer', districtId],
  ['Quality Officer', 'quality', 'quality_officer', null],
  ['State Officer', 'state', 'state_office', null],
  ['Demo Candidate One', 'candidate1', 'candidate', null],
  ['Demo Candidate Two', 'candidate2', 'candidate', null],
];

async function seed() {
  const password = process.env.DEMO_PASSWORD ?? 'SkillPass-demo-2026';
  if (password.length < 10 || password.length > 128) throw new Error('DEMO_PASSWORD must have 10 to 128 characters');
  const database = createDatabaseRepository();
  try {
    const hashes = await Promise.all(accounts.map(() => hashPassword(password)));
    await database.prisma.$transaction(async tx => {
      for (const [index, [name, localPart, role, district]] of accounts.entries()) {
        const email = localPart + demoDomain;
        const passwordHash = hashes[index]!;
        const existing = await tx.user.findUnique({ where: { email }, select: { role: true } });
        if (existing && existing.role !== role) throw new Error('Demo email already has a different role: ' + email);
        await tx.user.upsert({
          where: { email },
          create: { name, email, role, districtId: district, passwordHash },
          update: { districtId: district, passwordHash },
        });
      }
    });
    console.log(JSON.stringify({ event: 'seed.workflow_completed', accounts: accounts.length }));
  } finally {
    await database.close();
  }
}

void seed().catch(error => { console.error(error); process.exitCode = 1; });
