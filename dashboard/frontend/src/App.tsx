import { lazy } from 'react';
import { Routes, Route } from 'react-router-dom';
import Layout from './components/Layout';
import HomePage from './pages/HomePage';

// Everything except the landing page is route-split; Suspense boundaries live in Layout/GuildLayout.
const GuildLayout = lazy(() => import('./components/GuildLayout'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const GuildOverviewPage = lazy(() => import('./pages/GuildOverviewPage'));
const GuildPage = lazy(() => import('./pages/GuildPage'));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage'));

// Guild feature pages
const WelcomeMessagesPage = lazy(() => import('./pages/guild/WelcomeMessagesPage'));
const AutoRolesPage = lazy(() => import('./pages/guild/AutoRolesPage'));
const BulkRolePage = lazy(() => import('./pages/guild/BulkRolePage'));
const ModerationPage = lazy(() => import('./pages/guild/ModerationPage'));
const WarningsPage = lazy(() => import('./pages/guild/WarningsPage'));
const TempBansPage = lazy(() => import('./pages/guild/TempBansPage'));
const AutoDeletePage = lazy(() => import('./pages/guild/AutoDeletePage'));
const SpamProtectionPage = lazy(() => import('./pages/guild/SpamProtectionPage'));
const WordFiltersPage = lazy(() => import('./pages/guild/WordFiltersPage'));
const LinkProtectionPage = lazy(() => import('./pages/guild/LinkProtectionPage'));
const ReactionRolesPage = lazy(() => import('./pages/guild/ReactionRolesPage'));
const CustomCommandsPage = lazy(() => import('./pages/guild/CustomCommandsPage'));
const LevelingSettingsPage = lazy(() => import('./pages/guild/LevelingSettingsPage'));
const RoleRewardsPage = lazy(() => import('./pages/guild/RoleRewardsPage'));
const LeaderboardPage = lazy(() => import('./pages/guild/LeaderboardPage'));
const ScheduledMessagesPage = lazy(() => import('./pages/guild/ScheduledMessagesPage'));
const TicketsPage = lazy(() => import('./pages/guild/TicketsPage'));
const AdminPage = lazy(() => import('./pages/AdminPage'));

// Configuration & sync features
const BackupPage = lazy(() => import('./pages/guild/BackupPage'));
const SyncPage = lazy(() => import('./pages/guild/SyncPage'));

function App() {
  return (
    <Routes>
      <Route path="/" element={<Layout />}>
        {/* Public pages */}
        <Route index element={<HomePage />} />
        
        {/* Server selection */}
        <Route path="dashboard" element={<DashboardPage />} />

        {/* Bot admin panel */}
        <Route path="admin" element={<AdminPage />} />
        
        {/* Guild-specific pages with sidebar */}
        <Route path="dashboard/:guildId" element={<GuildLayout />}>
          <Route index element={<GuildOverviewPage />} />

          {/* Welcome */}
          <Route path="welcome" element={<WelcomeMessagesPage />} />
          <Route path="welcome/messages" element={<WelcomeMessagesPage />} />
          <Route path="welcome/autoroles" element={<AutoRolesPage />} />
          
          {/* Moderation */}
          <Route path="moderation" element={<ModerationPage />} />
          <Route path="moderation/actions" element={<ModerationPage />} />
          <Route path="moderation/warnings" element={<WarningsPage />} />
          <Route path="moderation/tempbans" element={<TempBansPage />} />
          <Route path="moderation/auto-delete" element={<AutoDeletePage />} />
          
          {/* Auto-Mod */}
          <Route path="automod" element={<SpamProtectionPage />} />
          <Route path="automod/spam" element={<SpamProtectionPage />} />
          <Route path="automod/filters" element={<WordFiltersPage />} />
          <Route path="automod/links" element={<LinkProtectionPage />} />
          
          {/* Reaction Roles */}
          <Route path="reaction-roles" element={<ReactionRolesPage />} />
          <Route path="roles" element={<AutoRolesPage />} />
          <Route path="roles/bulk" element={<BulkRolePage />} />
          
          {/* Custom Commands */}
          <Route path="commands" element={<CustomCommandsPage />} />
          
          {/* Leveling */}
          <Route path="leveling" element={<LevelingSettingsPage />} />
          <Route path="leveling/settings" element={<LevelingSettingsPage />} />
          <Route path="leveling/rewards" element={<RoleRewardsPage />} />
          <Route path="leveling/leaderboard" element={<LeaderboardPage />} />
          
          {/* Announcements */}
          <Route path="announcements" element={<ScheduledMessagesPage />} />
          <Route path="announcements/scheduled" element={<ScheduledMessagesPage />} />
          {/* Tickets */}
          <Route path="tickets" element={<TicketsPage />} />

          {/* Configuration snapshots */}
          <Route path="backup" element={<BackupPage />} />

          {/* Sync Settings */}
          <Route path="sync" element={<SyncPage />} />

          {/* Settings */}
          <Route path="settings" element={<GuildPage />} />
        </Route>
        
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

export default App;
