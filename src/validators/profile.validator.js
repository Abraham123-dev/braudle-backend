import { z } from 'zod';

export const onboardingSchema = z
  .object({
    studyLevel: z.string().trim().max(200).optional(),
    learningStyle: z.string().trim().max(200).optional(),
    goal: z.string().trim().max(200).optional(),
    level: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
    dailyStudyTarget: z.number().optional(),
    motivation: z.string().trim().max(200).optional(),
  })
  .strict();

export const updateProfileSchema = z
  .object({
    level: z.enum(['beginner', 'intermediate', 'advanced']).optional(),
    learningStyle: z.string().trim().min(1).max(200).optional(),
    goal: z.string().trim().min(1).max(200).optional(),
    studyLevel: z.string().trim().min(1).max(200).optional(),
    dailyStudyTarget: z.number().optional(),
    motivation: z.string().trim().min(1).max(200).optional(),
  })
  .strict();
