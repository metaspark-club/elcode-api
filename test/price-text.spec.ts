import { containsPrice } from '../src/knowledge/price-text.js';

it.each([
  'costs EGP 500',
  'costs 750 per month',
  '1,200 LE',
  '500 LE',
  'LE 500 per month',
  '1,200/month',
  'We charge 450 per hour',
  '750 L.E.',
  'Rs. 500',
  '$20',
  '20 USD',
  'EGP 1,500/session',
  'price: 300',
  'five hundred pounds per session',
  'Our fee is 300.',
  'Classes are 300 a month',
  'Private lessons are 450 an hour',
  'Monthly subscription: 750',
  'Subscription 750 monthly',
  'Tuition is 5000',
  'Session costs five hundred pounds',
  'Maximum 12 per session. The fee is 300.',
  'Membership costs ten dollars',
  'A class is twenty euros',
  'The day pass costs fifteen pounds',
  'Membership is 20 pounds',
])('detects a price in "%s"', (statement) => {
  expect(containsPrice(statement)).toBe(true);
});

it.each([
  'Founded in 2015',
  '500 members',
  'Open 06:00–23:00',
  'Sessions are available starting at 06:00.',
  '40% margin',
  '3 sessions per week',
  'Top 10 gym in Cairo',
  'Costs 40% less',
  'Prices dropped by 10%',
  'The first session is free.',
  'The project stayed within its $10,000 budget.',
  'Maximum 12 per session',
  'Maximum ١٢ per session',
  'Up to 20 per session',
  'At most 8 per class',
  'The kettlebell weighs 20 pounds',
  'Members lost 10 pounds on average',
  'She lifts 200 pounds',
])('allows non-price text in "%s"', (statement) => {
  expect(containsPrice(statement)).toBe(false);
});
