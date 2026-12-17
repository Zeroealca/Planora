import { supabase } from '@/lib/supabase/client'
import {
  mapBudgetItem,
  mapCategory,
  mapItem,
  mapItemSubarticle,
  mapOption,
  mapProject,
  mapSavingsMovement,
} from '@/lib/supabase/mappers'
import { supabaseErrorMessage } from '@/lib/supabase/errors'
import { invalidateCachedData, readThroughCache } from '@/lib/data-cache'
import type {
  Category,
  ItemWithOptions,
  LabelPreset,
  Project,
  ProjectSavingsMovement,
  SavingsMode,
  SavingsMovementType,
} from '@/types/domain'
import type { BudgetItem } from '@/utils/budget/calculations'
import type { SavingsPlan } from '@/utils/budget/savings'
import type { Database } from '@/types/database'
import { createItem } from '@/features/items/item-api'
import { createOption, selectOption } from '@/features/item-options/option-api'
import {
  buildProjectPayload,
  buildSavingsGoalPayload,
  buildSavingsModePayload,
  buildSavingsPlanPayload,
  type ProjectSavingsGoalInput,
} from './project-savings'
import {
  DEFAULT_PRIORITY_OPTIONS,
  DEFAULT_STATUS_OPTIONS,
  MOVE_IN_PRIORITY_OPTIONS,
} from './project-options'
import { MOVE_IN_TEMPLATE_CATEGORIES } from './templates'

type ProjectRow = Database['public']['Tables']['projects']['Row']
type CategoryRow = Database['public']['Tables']['categories']['Row']
type ItemRow = Database['public']['Tables']['items']['Row']
type OptionRow = Database['public']['Tables']['item_options']['Row']
type ItemSubarticleRow = Database['public']['Tables']['item_subarticles']['Row']

type ProjectBundleRow = ProjectRow & {
  categories: CategoryRow[] | null
  items: Array<
    ItemRow & {
      item_options: OptionRow[] | null
      item_subarticles: ItemSubarticleRow[] | null
    }
  > | null
}

export type ProjectListEntry = Project & { items: BudgetItem[] }
const PROJECT_LIST_CACHE_KEY = 'projects'
const projectBundleCacheKey = (projectId: string) => `project:${projectId}`
const PROJECT_CACHE_MAX_AGE_MS = 60_000

export async function fetchProjects(options: { force?: boolean } = {}): Promise<ProjectListEntry[]> {
  return readThroughCache(PROJECT_LIST_CACHE_KEY, fetchProjectsFromApi, {
    maxAgeMs: PROJECT_CACHE_MAX_AGE_MS,
    force: options.force,
  })
}

async function fetchProjectsFromApi(): Promise<ProjectListEntry[]> {
  const { data, error } = await supabase
    .from('projects')
    .select(
      '*, items(status, priority, category_id, quantity, estimated_cost, actual_cost, item_options(price, selected))',
    )
    .order('created_at', { ascending: false })

  if (error) throw new Error(supabaseErrorMessage(error))

  return (data ?? []).map((row) => {
    const bundle = row as unknown as ProjectRow & {
      items: Array<{
        status: string
        priority: string
        category_id: string | null
        quantity: string | null
        estimated_cost: string | null
        actual_cost: string | null
        item_options: Array<{
          price: string | null
          selected: boolean
        }> | null
      }> | null
    }
    return {
      ...mapProject(bundle),
      items: (bundle.items ?? []).map(mapBudgetItem),
    }
  })
}

/** Movements are fetched only for the goal projects visible in an overview. */
export async function listSavingsMovementsForProjects(
  projectIds: readonly string[],
): Promise<ProjectSavingsMovement[]> {
  if (projectIds.length === 0) return []

  const { data, error } = await supabase
    .from('project_savings_movements')
    .select('*')
    .in('project_id', [...projectIds])
    .order('movement_date', { ascending: false })

  if (error) throw new Error(supabaseErrorMessage(error))
  return (data ?? []).map(mapSavingsMovement)
}

export async function fetchProjectBundle(
  projectId: string,
  options: { force?: boolean } = {},
): Promise<{
  project: Project
  categories: Category[]
  items: ItemWithOptions[]
  savingsMovements: ProjectSavingsMovement[]
}> {
  return readThroughCache(projectBundleCacheKey(projectId), () => fetchProjectBundleFromApi(projectId), {
    maxAgeMs: PROJECT_CACHE_MAX_AGE_MS,
    force: options.force,
  })
}

async function fetchProjectBundleFromApi(projectId: string): Promise<{
  project: Project
  categories: Category[]
  items: ItemWithOptions[]
  savingsMovements: ProjectSavingsMovement[]
}> {
  const { data, error } = await supabase
    .from('projects')
    .select('*, categories(*), items(*, item_options(*), item_subarticles(*))')
    .eq('id', projectId)
    .single()

  if (error) throw new Error(supabaseErrorMessage(error))
  if (!data) throw new Error('Proyecto no encontrado.')

  const row = data as unknown as ProjectBundleRow
  const categories = (row.categories ?? [])
    .map(mapCategory)
    .sort((a, b) => a.display_order - b.display_order)

  const items = (row.items ?? []).map((itemRow) => ({
    ...mapItem(itemRow),
    options: (itemRow.item_options ?? []).map(mapOption),
    subarticles: (itemRow.item_subarticles ?? []).map(mapItemSubarticle),
  }))

  // Separate query avoids PostgREST schema-cache embed issues after new tables.
  const { data: movementRows, error: movementError } = await supabase
    .from('project_savings_movements')
    .select('*')
    .eq('project_id', projectId)
    .order('movement_date', { ascending: true })

  if (movementError) throw new Error(supabaseErrorMessage(movementError))

  const savingsMovements = (movementRows ?? [])
    .map(mapSavingsMovement)
    .sort(
      (a, b) =>
        a.movement_date.localeCompare(b.movement_date) ||
        a.name.localeCompare(b.name),
    )

  return {
    project: mapProject(row),
    categories,
    items,
    savingsMovements,
  }
}

export function invalidateProjectData(projectId?: string): void {
  invalidateCachedData(PROJECT_LIST_CACHE_KEY)
  if (projectId) invalidateCachedData(projectBundleCacheKey(projectId))
}

export async function createProject(input: {
  userId: string
  name: string
  description: string | null
  icon: string | null
  budget: number | null
  useMoveInTemplate: boolean
  /** Locked at creation: `goal` projects stay goals forever. */
  savingsMode?: SavingsMode
}): Promise<Project> {
  const label_preset: LabelPreset = input.useMoveInTemplate
    ? 'move_in'
    : 'default'
  const savingsMode: SavingsMode =
    input.savingsMode === 'goal' ? 'goal' : 'none'
  const payload = buildProjectPayload({
    name: input.name,
    description: input.description,
    icon: input.icon,
    label_preset,
    budget: savingsMode === 'goal' ? null : input.budget,
    savingsGoal:
      savingsMode === 'goal'
        ? {
            enabled: true,
            initialBalance: null,
            targetAmount: null,
            minimumReserve: null,
            monthlyContribution: null,
            startDate: null,
            accruesInterest: false,
            interestRateAnnual: null,
            interestRateType: 'tea',
            interestCompoundingFrequency: 'monthly',
          }
        : undefined,
  })

  const { data, error } = await supabase
    .from('projects')
    .insert({
      user_id: input.userId,
      ...payload,
      savings_mode: savingsMode,
      savings_goal_enabled: savingsMode === 'goal',
      status_options:
        DEFAULT_STATUS_OPTIONS as unknown as import('@/types/database').Json,
      priority_options: (input.useMoveInTemplate
        ? MOVE_IN_PRIORITY_OPTIONS
        : DEFAULT_PRIORITY_OPTIONS) as unknown as import('@/types/database').Json,
    })
    .select()
    .single()

  if (error) throw new Error(supabaseErrorMessage(error))
  const project = mapProject(data)

  if (input.useMoveInTemplate && savingsMode !== 'goal') {
    const rows = MOVE_IN_TEMPLATE_CATEGORIES.map((name, index) => ({
      project_id: project.id,
      name,
      display_order: index,
    }))
    const { error: catError } = await supabase.from('categories').insert(rows)
    if (catError) throw new Error(supabaseErrorMessage(catError))
  }

  invalidateProjectData()
  return project
}

export async function updateProject(
  projectId: string,
  input: {
    name: string
    description: string | null
    icon: string | null
    budget: number | null
    label_preset: LabelPreset
  },
): Promise<void> {
  const { error } = await supabase
    .from('projects')
    .update({
      name: input.name.trim(),
      description: input.description,
      icon: input.icon,
      budget: input.budget,
      label_preset: input.label_preset,
    })
    .eq('id', projectId)

  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
}

export async function updateProjectSavingsGoal(
  projectId: string,
  goal: ProjectSavingsGoalInput,
): Promise<void> {
  const { error } = await supabase
    .from('projects')
    .update({
      ...buildSavingsGoalPayload({ ...goal, enabled: true }),
      savings_mode: 'goal',
      savings_goal_enabled: true,
    })
    .eq('id', projectId)

  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
}

export async function updateProjectSavingsPlan(
  projectId: string,
  plan: SavingsPlan,
  currentMode: SavingsMode = 'none',
): Promise<void> {
  if (currentMode === 'goal') {
    throw new Error(
      'Este proyecto es una meta de ahorro y no admite plan de compras.',
    )
  }
  const { error } = await supabase
    .from('projects')
    .update(buildSavingsPlanPayload(plan))
    .eq('id', projectId)

  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
}

export async function updateProjectSavingsMode(
  projectId: string,
  mode: SavingsMode,
  currentMode: SavingsMode,
): Promise<void> {
  if (currentMode === 'goal') {
    throw new Error(
      'Este proyecto es una meta de ahorro y no puede cambiar de tipo.',
    )
  }
  if (mode === 'goal') {
    throw new Error(
      'La meta de ahorro solo se elige al crear el proyecto y no se puede activar después.',
    )
  }
  if (mode !== 'none' && mode !== 'plan') {
    throw new Error('Modo de ahorro no válido.')
  }

  const { error } = await supabase
    .from('projects')
    .update(buildSavingsModePayload(mode))
    .eq('id', projectId)

  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
}

export async function updateProjectBudget(
  projectId: string,
  budget: number | null,
): Promise<void> {
  const { error } = await supabase
    .from('projects')
    .update({ budget })
    .eq('id', projectId)

  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
}

/** @deprecated Use updateProjectSavingsPlan */
export async function updateProjectSavings(
  projectId: string,
  savings: SavingsPlan,
): Promise<void> {
  await updateProjectSavingsPlan(projectId, savings)
}

export async function createSavingsMovement(
  projectId: string,
  input: {
    name: string
    movement_date: string
    amount: number
    movement_type: SavingsMovementType
    movement_kind: ProjectSavingsMovement['movement_kind']
    description: string | null
  },
): Promise<ProjectSavingsMovement> {
  const { data, error } = await supabase
    .from('project_savings_movements')
    .insert({
      project_id: projectId,
      name: input.name.trim(),
      movement_date: input.movement_date,
      amount: input.amount,
      movement_type: input.movement_type,
      movement_kind: input.movement_kind,
      description: input.description,
    })
    .select()
    .single()

  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
  return mapSavingsMovement(data)
}

export async function updateSavingsMovement(
  movementId: string,
  input: {
    name: string
    movement_date: string
    amount: number
    movement_type: SavingsMovementType
    movement_kind: ProjectSavingsMovement['movement_kind']
    description: string | null
  },
): Promise<void> {
  const { error } = await supabase
    .from('project_savings_movements')
    .update({
      name: input.name.trim(),
      movement_date: input.movement_date,
      amount: input.amount,
      movement_type: input.movement_type,
      movement_kind: input.movement_kind,
      description: input.description,
    })
    .eq('id', movementId)

  if (error) throw new Error(supabaseErrorMessage(error))
}

export async function deleteSavingsMovement(movementId: string): Promise<void> {
  const { error } = await supabase
    .from('project_savings_movements')
    .delete()
    .eq('id', movementId)

  if (error) throw new Error(supabaseErrorMessage(error))
}

export async function deleteProject(projectId: string): Promise<void> {
  const { error } = await supabase.from('projects').delete().eq('id', projectId)
  if (error) throw new Error(supabaseErrorMessage(error))
  invalidateProjectData(projectId)
}

export type DuplicateProjectMode = 'full' | 'config'

/**
 * Duplicates a project.
 * - `config`: budget, savings goal, movements, status/priority options, categories (no items).
 * - `full`: same as config plus items and their options.
 */
export async function duplicateProject(
  sourceProjectId: string,
  userId: string,
  mode: DuplicateProjectMode,
): Promise<Project> {
  const { project, categories, items, savingsMovements } =
    await fetchProjectBundle(sourceProjectId)
  const copyName = `${project.name} (copia)`

  const { data, error } = await supabase
    .from('projects')
    .insert({
      user_id: userId,
      name: copyName,
      description: project.description,
      icon: project.icon,
      budget: project.budget,
      label_preset: project.label_preset,
      status_options:
        project.status_options as unknown as import('@/types/database').Json,
      priority_options:
        project.priority_options as unknown as import('@/types/database').Json,
      savings_mode: project.savings_mode,
      savings_goal_enabled: project.savings_mode === 'goal',
      savings_initial_balance: project.savings_initial_balance,
      savings_target_amount: project.savings_target_amount,
      savings_minimum_reserve: project.savings_minimum_reserve,
      savings_goal_monthly_amount: project.savings_goal_monthly_amount,
      savings_goal_start_date: project.savings_goal_start_date,
      savings_amount: project.savings_amount,
      savings_accrues_interest: project.savings_accrues_interest,
      savings_interest_rate_annual: project.savings_interest_rate_annual,
      savings_interest_rate_type: project.savings_interest_rate_type,
      savings_interest_compounding_frequency:
        project.savings_interest_compounding_frequency,
      savings_start_date: project.savings_start_date,
      savings_end_date: project.savings_end_date,
    })
    .select()
    .single()

  if (error) throw new Error(supabaseErrorMessage(error))
  const created = mapProject(data)

  try {
    if (savingsMovements.length > 0) {
      const { error: movementError } = await supabase
        .from('project_savings_movements')
        .insert(
          savingsMovements.map((movement) => ({
            project_id: created.id,
            name: movement.name,
            movement_date: movement.movement_date,
            amount: movement.amount,
            movement_type: movement.movement_type,
            movement_kind: movement.movement_kind,
            description: movement.description,
          })),
        )
      if (movementError) throw new Error(supabaseErrorMessage(movementError))
    }

    const categoryIdMap = new Map<string, string>()
    if (categories.length > 0) {
      const { data: catRows, error: catError } = await supabase
        .from('categories')
        .insert(
          categories.map((category) => ({
            project_id: created.id,
            name: category.name,
            display_order: category.display_order,
          })),
        )
        .select()

      if (catError) throw new Error(supabaseErrorMessage(catError))
      const inserted = (catRows ?? [])
        .map(mapCategory)
        .sort(
          (a, b) =>
            a.display_order - b.display_order || a.name.localeCompare(b.name),
        )
      const sources = [...categories].sort(
        (a, b) =>
          a.display_order - b.display_order || a.name.localeCompare(b.name),
      )
      for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index]
        const match = inserted[index]
        if (source && match) categoryIdMap.set(source.id, match.id)
      }
    }

    if (mode === 'full' && items.length > 0) {
      for (const item of items) {
        const createdItem = await createItem(
          created.id,
          {
            name: item.name,
            description: item.description,
            category_id: item.category_id
              ? (categoryIdMap.get(item.category_id) ?? null)
              : null,
            status: item.status,
            priority: item.priority,
            quantity: item.quantity,
            estimated_cost: item.estimated_cost,
            actual_cost: item.actual_cost,
            purchase_url: item.purchase_url,
            notes: item.notes,
          },
          project.status_options,
        )

        if (item.completed_at) {
          const { error: completedError } = await supabase
            .from('items')
            .update({ completed_at: item.completed_at })
            .eq('id', createdItem.id)
          if (completedError)
            throw new Error(supabaseErrorMessage(completedError))
        }

        for (const option of item.options) {
          const createdOption = await createOption(createdItem.id, {
            name: option.name,
            brand: option.brand,
            model: option.model,
            price: option.price,
            store: option.store,
            product_url: option.product_url,
            description: option.description,
            specifications: option.specifications,
            notes: option.notes,
          })
          if (option.selected) {
            await selectOption(createdOption.id)
          }
        }
      }
    }
  } catch (err) {
    await supabase.from('projects').delete().eq('id', created.id)
    throw err
  }

  invalidateProjectData()
  return created
}
