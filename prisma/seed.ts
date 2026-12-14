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
  { name: "Plumbing", description: "Pipe repairs, leaks, bathroom and kitchen fittings" },
  { name: "Electrical", description: "Wiring, sockets, lighting, and breaker panels" },
  { name: "Carpentry", description: "Doors, cabinets, and custom woodwork" },
  { name: "Painting", description: "Interior and exterior painting and finishing" },
  { name: "Appliances", description: "AC, fridge, and washing machine repairs" },
  { name: "Cleaning", description: "Home, office, and post-construction cleaning" },
  { name: "Tiling", description: "Floor tiling, plastering, and brickwork" },
  { name: "Welding", description: "Gates, burglar bars, and metal fabrication" },
  { name: "Generators", description: "Generator servicing, inverter, and solar setup" },
  { name: "Phone Repair", description: "Phone and laptop screen, battery, and software fixes" },
  { name: "Tailoring", description: "Custom clothing, alterations, and native wear" },
  { name: "Hair", description: "Haircuts, braiding, and hair styling" },
  { name: "Barbing", description: "Haircuts, shaving, and grooming" },
  { name: "Makeup", description: "Makeup artistry, gele tying, and nails" },
  { name: "Mechanic", description: "Car servicing, engine, and brake repair" },
  { name: "Vulcanizer", description: "Tyre repair, replacement, and wheel balancing" },
  { name: "Auto Electric", description: "Car wiring, alternators, and car AC" },
  { name: "Car Wash", description: "Car washing, interior cleaning, and polishing" },
  { name: "POP Ceiling", description: "POP ceiling design and wall finishing" },
  { name: "Aluminium", description: "Windows, sliding doors, and glass installation" },
  { name: "Roofing", description: "Roof installation, repairs, and waterproofing" },
  { name: "Borehole", description: "Borehole drilling, pumps, and water tanks" },
  { name: "CCTV", description: "CCTV, alarms, electric fencing, and access control" },
  { name: "DSTV", description: "DSTV and GOtv installation and dish alignment" },
  { name: "Fumigation", description: "Pest, rodent, and insect control" },
  { name: "Gardening", description: "Lawn care, garden design, and tree trimming" },
  { name: "Moving", description: "House moving, truck hire, and goods delivery" },
  { name: "Catering", description: "Catering, small chops, and event decoration" },
  { name: "Photography", description: "Event, portrait, and product photo and video" },
  { name: "Laundry", description: "Washing, ironing, dry cleaning, and pickup" },
  { name: "Tutoring", description: "Home lessons, exam prep, and skills training" },
  { name: "Interior", description: "Interior styling, curtains, and upholstery" },
  { name: "Furniture", description: "Custom sofas, beds, wardrobes, and office furniture" },
  { name: "Chef", description: "Private chefs, meal prep, and home cooking" },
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
