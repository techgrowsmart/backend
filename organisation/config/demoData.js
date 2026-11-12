const bcrypt = require('bcrypt');

// Fictional local demo data used to seed an empty organisation data folder.
function createDemoData() {
  const now = new Date();
  return {
    user: {
      id: 1, name: 'Aarav Sharma', email: 'demo@growsmart.example',
      phone: '0000000000', password_hash: bcrypt.hashSync('GrowSmart@123', 10),
      role: 'organisation_owner', email_verified_at: null, phone_verified_at: null,
      created_at: now, updated_at: now,
    },
    organisation: {
      id: 1, owner_user_id: 1, organisation_name: 'GrowSmart Demo Academy',
      category: 'coaching_institute',
      description: 'A fictional demo academy offering Mathematics, Science, English and exam preparation for Classes 6–12. Explore this sample organisation locally.',
      address: 'Demo Campus, 123 Learning Lane, Indiranagar', city: 'Bengaluru',
      state: 'Karnataka', pin_code: '560038', website_url: 'https://example.com',
      publication_status: 'draft', profile_completion_percentage: 75,
      created_at: now, updated_at: now,
    },
    location: {
      id: 1, organisation_id: 1, latitude: 12.9784, longitude: 77.6408,
      formatted_address: 'Demo Campus, 123 Learning Lane, Indiranagar, Bengaluru, Karnataka 560038',
      city: 'Bengaluru', state: 'Karnataka', pin_code: '560038',
      created_at: now, updated_at: now,
    },
    contact: {
      id: 1, organisation_id: 1, contact_person_name: 'Aarav Sharma',
      designation: 'Academy Director', phone: '0000000000',
      email: 'demo@growsmart.example', alternate_phone: '0000000001',
      public_visibility_settings: { phone: true, email: true },
      created_at: now, updated_at: now,
    },
  };
}

module.exports = { createDemoData };
