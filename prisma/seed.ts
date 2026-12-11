import { existsSync } from 'node:fs';
import { config as loadEnv } from 'dotenv';
import * as bcrypt from 'bcrypt';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, Role } from '@prisma/client';

const envFile = process.env.NODE_ENV ? `.env.${process.env.NODE_ENV}` : null;
if (envFile && existsSync(envFile)) {
  loadEnv({ path: envFile });
}
loadEnv({ path: '.env' });

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is not configured');
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }),
});

const DEFAULT_CATEGORIES = [
  {
    name: 'Plumbing',
    description: 'Pipe repairs, leak fixes, bathroom and kitchen installations',
  },
  {
    name: 'Electrical',
    description: 'Wiring, sockets, breaker panels, lighting, and inverter setup',
  },
  {
    name: 'Carpentry',
    description: 'Furniture repair, doors, cabinets, and custom woodwork',
  },
  {
    name: 'Painting',
    description: 'Interior and exterior wall painting, priming, and finishing',
  },
  {
    name: 'AC & Appliance Repair',
    description: 'Air conditioner servicing, fridge, and washing machine repairs',
  },
  {
    name: 'Cleaning',
    description: 'Home deep cleaning, post-construction, and office cleaning',
  },
  {
    name: 'Masonry & Tiling',
    description: 'Floor tiling, plastering, brickwork, and waterproofing',
  },
  {
    name: 'Welding & Metalwork',
    description: 'Gates, burglar bars, railings, and structural fabrication',
  },
];

async function main() {
  for (const cat of DEFAULT_CATEGORIES) {
    await prisma.serviceCategory.upsert({
      where: { name: cat.name },
      update: { description: cat.description },
      create: {
        name: cat.name,
        description: cat.description,
        isActive: true,
      },
    });
  }
  console.log(`Seeded ${DEFAULT_CATEGORIES.length} service categories.`);

  const adminEmail = process.env.ADMIN_SEED_EMAIL ?? 'admin@fixconnect.app';
  const adminPhone = process.env.ADMIN_SEED_PHONE ?? '+2348000000000';
  const adminPassword = process.env.ADMIN_SEED_PASSWORD ?? 'Admin@123456';

  const existingAdmin = await prisma.user.findUnique({
    where: { email: adminEmail },
  });

  if (!existingAdmin) {
    const passwordHash = await bcrypt.hash(adminPassword, 10);
    await prisma.user.create({
      data: {
        email: adminEmail,
        phone: adminPhone,
        firstName: 'FixConnect',
        lastName: 'Admin',
        passwordHash,
        role: Role.ADMIN,
        isVerified: true,
        isActive: true,
      },
    });
    console.log(`Created initial admin user: ${adminEmail}`);
  } else {
    console.log(`Admin user already exists: ${adminEmail}`);
  }
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
