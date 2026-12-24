import { useMemo, memo } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ExternalLink, Plus } from 'lucide-react'
import { useGroupStore, useGroupUIStore } from '@/components/group/stores'
import { Members, Overview, Reports, GroupSettings } from '@/components/group/sections'
import { EmptyState } from '@/components/group/shared'
import { useCloudSyncStatus } from '@/components/common/useCloudSyncStatus'

interface GroupContentProps {
  onMembersChange: () => void
  deselectMemberTrigger?: number
  onHasSelectedMemberChange?: (hasSelectedMember: boolean) => void
  onDaysTrackedChange?: (daysTracked: number, loading: boolean) => void
  onExportHandlersReady?: (handlers: { exportCSV: () => void; exportAllGroupsCSV?: () => void }) => void
}

function GroupContentComponent({
  onMembersChange,
  deselectMemberTrigger,
  onHasSelectedMemberChange,
  onDaysTrackedChange,
  onExportHandlersReady
}: GroupContentProps) {
  const selectedGroup = useGroupStore((state) => state.selectedGroup)
  const groupsLength = useGroupStore((state) => state.groups.length)
  const members = useGroupStore((state) => state.members)
  const activeSection = useGroupUIStore((state) => state.activeSection)
  const openAddMember = useGroupUIStore((state) => state.openAddMember)
  const openEditMember = useGroupUIStore((state) => state.openEditMember)
  const openCreateGroup = useGroupUIStore((state) => state.openCreateGroup)
  const { isReady, isPaired, allowKioskDirectoryManagement, cloudUrl, organizationSlug, canManageDirectory } =
    useCloudSyncStatus()
  const isCloudManaged = isReady && isPaired && !allowKioskDirectoryManagement
  const cloudGroupsUrl =
    isPaired && organizationSlug ? `${cloudUrl}/app/${encodeURIComponent(organizationSlug)}/groups` : `${cloudUrl}/app`

  const handleMembersChange = () => {
    onMembersChange()
  }

  const selectedGroupId = selectedGroup?.id
  const hasSelectedGroup = useMemo(() => {
    if (!selectedGroup || !selectedGroupId) return false
    const currentGroups = useGroupStore.getState().groups
    if (currentGroups.length === 0) return true
    return currentGroups.some((g) => g.id === selectedGroupId)
  }, [selectedGroup, selectedGroupId])
  const hasGroups = groupsLength > 0

  const motionProps = {
    initial: { opacity: 0, scale: 0.995 },
    animate: { opacity: 1, scale: 1 },
    exit: { opacity: 0, scale: 0.995 },
    transition: { duration: 0.18, ease: 'easeOut' as const }
  }

  if (!hasSelectedGroup || !selectedGroup) {
    return (
      <div className='h-full px-6 pt-6'>
        <EmptyState
          title={hasGroups ? 'Select a group to continue' : 'No groups created'}
          description={
            hasGroups ? 'Choose a group from the sidebar to view overview, reports, members, and rules.'
            : isCloudManaged ?
              'Groups are managed in Facenox. Create one in the web dashboard and it will sync automatically to this computer.'
            : canManageDirectory ?
              'Create a group to start organizing members and recording attendance.'
            : 'No groups are available on this computer yet.'
          }
          action={
            !hasGroups && canManageDirectory ?
              {
                label: 'Create group',
                onClick: openCreateGroup,
                icon: <Plus className='size-3' />
              }
            : !hasGroups && isCloudManaged ?
              {
                label: 'Open dashboard',
                onClick: () => window.open(cloudGroupsUrl, '_blank', 'noopener,noreferrer'),
                icon: <ExternalLink className='size-3' />
              }
            : undefined
          }
          className='h-full'
        />
      </div>
    )
  }

  return (
    <div className='relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'>
      <AnimatePresence mode='wait'>
        {activeSection === 'overview' && (
          <motion.div
            key={`overview-${selectedGroupId}`}
            {...motionProps}
            className='relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'>
            <Overview
              group={selectedGroup}
              members={members}
              onAddMember={canManageDirectory ? openAddMember : undefined}
            />
          </motion.div>
        )}

        {activeSection === 'reports' && (
          <motion.div
            key={`reports-${selectedGroupId}`}
            {...motionProps}
            className='relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'>
            <Reports
              group={selectedGroup}
              onDaysTrackedChange={onDaysTrackedChange}
              onExportHandlersReady={onExportHandlersReady}
              onAddMember={canManageDirectory ? openAddMember : undefined}
            />
          </motion.div>
        )}

        {activeSection === 'members' && (
          <motion.div
            key={`members-${selectedGroupId}`}
            {...motionProps}
            className='relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'>
            <Members
              group={selectedGroup}
              members={members}
              onMembersChange={handleMembersChange}
              onEdit={canManageDirectory ? openEditMember : undefined}
              onAdd={canManageDirectory ? openAddMember : undefined}
              deselectMemberTrigger={deselectMemberTrigger}
              onHasSelectedMemberChange={onHasSelectedMemberChange}
            />
          </motion.div>
        )}

        {activeSection === 'settings' && (
          <motion.div
            key={`settings-${selectedGroupId}`}
            {...motionProps}
            className='relative flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden'>
            <GroupSettings group={selectedGroup} onGroupsChanged={handleMembersChange} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}

export const GroupContent = memo(GroupContentComponent)
