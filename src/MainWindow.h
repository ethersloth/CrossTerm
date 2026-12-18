#pragma once

#include <QMainWindow>

#include <memory>
#include <functional>

class QTreeWidget;
class QDockWidget;
class SessionTabWidget;
class TerminalWidget;
class QTreeWidgetItem;
class QLineEdit;
class QMenu;
class QAction;
class ProfileManager;
class SecretStore;
class ConnectionProfile;
class QCloseEvent;
class AiAssistantWidget;
class QPlainTextEdit;
class QLabel;
class QProgressBar;
class QTreeWidget;

class MainWindow final : public QMainWindow
{
    Q_OBJECT
public:
    explicit MainWindow(QWidget *parent = nullptr,
                        std::function<void(const QString &, int)> startupProgress = {});
    ~MainWindow() override;

protected:
    void closeEvent(QCloseEvent *event) override;

private slots:
    void openSelectedSession(QTreeWidgetItem *item, int column);
    void onSessionContextMenu(const QPoint &pos);
    void onSessionFilterChanged(const QString &text);
    void onGlobalOptions();
    void onNewSession();
    void onNewLocalShell();
    void openEditorFile();
    void openProjectFolder();
    void openProjectFile(const QString &path);
    void saveEditorFile();
    void closeCurrentTab();
    void closeTab(int index);

private:
    void buildUi();
    void buildMenus();
    void populateSessions();
    void openProfileSession(const ConnectionProfile &profile);
    void reconcileSessionTree();
    void createFolder(const QString &parentPath);
    void renameFolderInteractive(const QString &path);
    void deleteFolderInteractive(const QString &path);
    void exportFolder(const QString &rootPath);
    void importFolder(const QString &targetPath);
    QStringList recentSessionNames() const;
    void pushRecentSession(const QString &name);
    static TerminalWidget *terminalForPage(QWidget *page);
    void refreshSavedCommands(const QString &profileName,
                              const QList<QPair<QString, QString>> &commands,
                              QWidget *exceptPage = nullptr);

    QTreeWidget *m_sessionTree = nullptr;
    QLineEdit *m_sessionFilterEdit = nullptr;
    SessionTabWidget *m_tabs = nullptr;
    QDockWidget *m_sessionsDock = nullptr;
    QDockWidget *m_aiDock = nullptr;
    QDockWidget *m_projectDock = nullptr;
    QDockWidget *m_metricsDock = nullptr;
    QDockWidget *m_terminalDock = nullptr;
    AiAssistantWidget *m_aiAssistant = nullptr;
    QPlainTextEdit *m_editor = nullptr;
    QTreeWidget *m_projectTree = nullptr;
    QLabel *m_editorHeader = nullptr;
    QLabel *m_cpuMetric = nullptr;
    QLabel *m_memoryMetric = nullptr;
    QLabel *m_diskMetric = nullptr;
    QString m_projectRoot;
    QString m_editorPath;
    QLabel *m_connectionIndicator = nullptr;
    QLabel *m_workstationStatus = nullptr;
    QMenu *m_savedCommandsMenu = nullptr;
    QAction *m_saveWorkspaceAction = nullptr;
    ProfileManager *m_profileManager = nullptr;
    std::unique_ptr<SecretStore> m_secretStore;
};
